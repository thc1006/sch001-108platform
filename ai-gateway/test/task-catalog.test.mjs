/**
 * 正式上線的任務清單（task-catalog.mjs）：每個定義都過得了啟動時的檢查，各任務的輸入與輸出
 * 規格符合頁面的需要。
 *
 * 執行：npm run test:ai-gateway
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

import { TASK_DEFINITIONS } from '../src/task-catalog.mjs';
import { createCatalog, validateInput, buildMessages, finalizeOutput } from '../src/tasks.mjs';
import { estimateTokens, jsonFormatPrompt } from '../src/generate.mjs';
import { loadLlmConfig } from '../src/config.mjs';

const catalog = createCatalog(TASK_DEFINITIONS);

test('每個任務定義都過得了啟動時的檢查（id、欄位、schema），沒有重複的 id', () => {
    assert.equal(catalog.size, TASK_DEFINITIONS.length);
    assert.ok(catalog.size >= 1);
});

test('每個任務都組得出訊息：學生的資料只在 user 訊息、包在資料標記裡', () => {
    for (const task of catalog.values()) {
        const input = Object.fromEntries(Object.keys(task.input).map((name) => [name, '測試內容']));
        const [system, user] = buildMessages(task, validateInput(task, input));
        assert.equal(system.role, 'system');
        assert.doesNotMatch(system.content, /測試內容/, task.id);
        assert.match(user.content, /^<資料-[0-9a-f]{12} 欄位="[^"]+">\n測試內容\n<\/資料-[0-9a-f]{12}>/, task.id);
    }
});

// 語氣詞只能出現在否定的指令裡（「避免熱情的口號」）。以逗號、分號、句號分句，分句要以否定的動詞開頭，
// 後面不能再有「要」「請」這類要求：「請不時加油打氣」「不只要清楚也要親切」都算要求語氣。
// 「鼓勵」不列：具體指出寫得好的地方、鼓勵學生保留，是允許的。只查全形驚嘆號，ColleGo! 這類名稱帶半形的。
const TONE_WORDS = /親切|活潑|溫暖|熱情|加油|！/;
const NEGATED = /^\s*(?:不寫|不要|不用|避免|勿|別)(?:(?!要|請|應|需)[^])*$/;
function toneOutsideNegation(text) {
    return text.split(/[，；。\n]/).filter((clause) => TONE_WORDS.test(clause) && !NEGATED.test(clause));
}

test('toneOutsideNegation：要求語氣的句子抓得到，否定的指令不算', () => {
    for (const text of [
        '請用親切、鼓勵的語氣回答學生的問題。', '請用活潑、鼓勵的語氣，並以 Markdown 的星號列表格式回傳。', '語氣友善、熱情。',
        '結尾加一句加油', '回答要溫暖', '你做得很好！', '請不時加油打氣', '不只要清楚，也要親切', '不只要清楚也要親切',
        '不要只寫缺點也要溫暖',
    ]) {
        assert.equal(toneOutsideNegation(text).length, 1, text);
    }
    for (const text of [
        '可以具體說出寫得好的地方，不寫空泛的客套話，不用驚嘆號和表情符號。', '具體指出優點，鼓勵學生把這段留著。', '避免熱情的口號。',
        '以上取自 ColleGo! 的學群頁',
    ]) {
        assert.deepEqual(toneOutsideNegation(text), [], text);
    }
});

test('每個任務的 system 訊息都要求語氣平實、可以具體指出優點，沒有要求親切、溫暖這類語氣', () => {
    for (const task of catalog.values()) {
        const input = Object.fromEntries(Object.keys(task.input).map((name) => [name, '測試內容']));
        const [system] = buildMessages(task, validateInput(task, input));
        assert.match(system.content, /語氣平實/, task.id);
        assert.match(system.content, /可以具體說出寫得好的地方/, task.id);
        assert.match(system.content, /不用驚嘆號和表情符號/, task.id);
        assert.deepEqual(toneOutsideNegation(system.content), [], task.id);
    }
});

// 共用規則不列禁用的句型。2026-11-05 直接打 WinLab 量 civic-tech-suggestion（不相關的興趣），reasoning tokens
// 平均對同批 main 的比值：列「不用破折號、「不是…而是」「不只…更」和粗體小標加冒號的條列」1.82（7 次）、
// 再加「很多」1.46（7 次）、不列 1.40（7 次）。後兩組的差距大半是起伏，拿掉是因為 1.82 那組。要加回來先照
// 同樣的方法量。指令本身也不用破折號，模型可能跟著指令的寫法寫。
test('system 訊息不列禁用的句型，裡面也沒有破折號', () => {
    for (const task of catalog.values()) {
        const input = Object.fromEntries(Object.keys(task.input).map((name) => [name, '測試內容']));
        const [system] = buildMessages(task, validateInput(task, input));
        assert.doesNotMatch(system.content, /不用破折號|「不是…而是」|「不只…更」|「很多」/, task.id);
        assert.doesNotMatch(system.content, /[—―─]/, task.id);
    }
});

// JSON 任務沒有開場和結尾；star-analysis 的修改範例是學生口吻的心得，照慣例用學到什麼收尾，不能被砍掉。
test('文字任務的 system 訊息要求直接回答，結尾不總結也不打氣；JSON 任務沒有這句', () => {
    for (const task of catalog.values()) {
        const input = Object.fromEntries(Object.keys(task.input).map((name) => [name, '測試內容']));
        const [system] = buildMessages(task, validateInput(task, input));
        assert.equal(system.content.includes('直接回答，結尾不總結也不打氣。'), task.output.type === 'markdown', task.id);
        if (task.output.type === 'json') assert.doesNotMatch(system.content, /結尾|總結|直接回答|打氣/, task.id);
    }
});

// 學生會照著 AI 寫的校名、校系規定、課程和網址去找或去準備，編出來的會讓他白跑一趟。star-analysis 另外要求用括號標出待補的地方。
test('每個任務的 system 訊息都要求不編造學校、校系規定、課程、統計數字、人名、他人說法和網址，不知道就說不知道', () => {
    for (const task of catalog.values()) {
        const input = Object.fromEntries(Object.keys(task.input).map((name) => [name, '測試內容']));
        const [system] = buildMessages(task, validateInput(task, input));
        assert.ok(system.content.includes('不編造學校、校系規定、課程、統計數字、人名、他人說法和網址，不知道就說不知道。'), task.id);
    }
});

// 角色寫在共用規則（「AI 學習顧問」），任務指令直接寫要做什麼。「專業的…顧問」「創新且可執行」這類字
// 可能讓回答跟著寫得像顧問報告。「專業的」「顧問」只查第一行，後面的學群與專案資料照頁面抄；
// 以「你是」「身為」「作為」開頭的行，整份都查。KEEP_ROLE 的任務第一行整句照原本的寫，理由見各任務的註解。
const KEEP_ROLE = {
    'star-analysis': '你是一位專業的學習歷程檔案顧問。請根據 STAR 原則（Situation 情境、Task 任務、Action 行動、Result 結果），分析這位高中生寫的「心得反思」：',
    'civic-tech-suggestion': '你是「台灣教育處方籤」平台的 AI 探索助手，正在協助一位台灣高中生找到適合的公民科技專案作為自主學習主題。',
    'competency-analysis': '你是一位專業的 108 課綱學習歷程顧問。請根據學生描述的「活動經驗」，分析其中最能體現的 2～3 項核心素養，',
    'topic-ideas': '你是一位專業的台灣高中教育顧問，專長是引導學生進行自主學習。請根據學生提供的「興趣關鍵字」，為他發想 3 個具體、高中生做得到的跨領域自主學習主題，放在 ideas 裡。每個主題包含：',
};

test('任務指令不另外指定角色（KEEP_ROLE 除外），不用「專業的」「創新且可執行」這類字', () => {
    for (const id of Object.keys(KEEP_ROLE)) assert.ok(catalog.has(id), `KEEP_ROLE 的 ${id} 不在任務清單裡`);
    for (const task of catalog.values()) {
        const [first] = task.instructions.split('\n');
        if (KEEP_ROLE[task.id]) {
            assert.equal(first, KEEP_ROLE[task.id], task.id);
            assert.doesNotMatch(task.instructions.slice(first.length), /^(?:你是|身為|作為)|創新且可執行/m, task.id);
            continue;
        }
        assert.doesNotMatch(first, /^(?:你是|身為|作為一位)|專業的|顧問|助手/, task.id);
        assert.doesNotMatch(task.instructions, /^(?:你是|身為|作為)/m, task.id);
        assert.doesNotMatch(task.instructions, /你是一位|創新且可執行/, task.id);
    }
});

// 依據見 task-catalog.mjs 的 TASK_DEFINITIONS。
test('任務都不設 timeoutMs，沿用 LLM_TASK_TIMEOUT_MS', () => {
    for (const task of catalog.values()) assert.equal(task.timeoutMs, undefined, task.id);
});

// 依據見 task-catalog.mjs 的 TASK_DEFINITIONS
test('文字任務都有 maxOutputChars，遠大於指令要的字數；JSON 任務沒有', () => {
    const caps = Object.fromEntries([...catalog.values()].filter((t) => t.output.type === 'markdown').map((t) => [t.id, t.maxOutputChars]));
    assert.deepEqual(caps, { 'competency-analysis': 2400, 'career-chat': 1200, 'civic-tech-suggestion': 3600 });
    for (const [id, asked, upper] of [['career-chat', /回答約 300～500 字/, 500], ['civic-tech-suggestion', /整份回答不超過 900 字/, 900]]) {
        assert.match(catalog.get(id).instructions, asked, id);
        assert.ok(catalog.get(id).maxOutputChars >= 2 * upper, id);
    }
    for (const task of catalog.values()) {
        if (task.output.type === 'json') assert.equal(task.maxOutputChars, undefined, task.id);
    }
});

// 輸入寫滿字數、追問帶滿 3 輪時，第一輪仍拿得到完整的 max_tokens，回答才不會因為題目太長而被壓短
test('每個任務寫滿輸入字數，估算的題目加 max_tokens 仍放得進 context', () => {
    const llm = loadLlmConfig({}, { warn: () => {} });
    for (const task of catalog.values()) {
        const input = Object.fromEntries(Object.entries(task.input).map(([name, spec]) => [name, '寫'.repeat(spec.maxLength)]));
        if (task.history) {
            const [name, spec] = Object.entries(task.input)[0];
            // 閘道可能在回答後面補上專線那幾行，歷史回答會帶著它們
            const answer = ['答'.repeat(task.maxOutputChars), ...(task.history.carry ?? []).map(({ line }) => line)].join('\n\n');
            input.history = Array.from({ length: task.history.maxTurns }, () => ({ [name]: '問'.repeat(spec.maxLength), answer }));
        }
        const format = task.responseFormat ? estimateTokens(jsonFormatPrompt(task.responseFormat)) : 0;
        const tokens = buildMessages(task, input).reduce((sum, m) => sum + estimateTokens(m.content) + 16, format);
        assert.ok(tokens + llm.maxTokens + 256 <= llm.contextTokens, `${task.id}：估算 ${tokens} tokens`);
    }
});

test('starter-pack：初步想法最多 500 字（頁面的輸入框同樣限制 500）', () => {
    const task = catalog.get('starter-pack');
    assert.equal(validateInput(task, { topic: '貓'.repeat(500) }).topic.length, 500);
    assert.throws(() => validateInput(task, { topic: '貓'.repeat(501) }), { code: 'invalid_input', field: 'topic' });
});

test('starter-pack：輸出要剛好 3 個探索問題與 3 種資源類型，主題不能是空的', () => {
    const task = catalog.get('starter-pack');
    const ok = {
        suggested_topic: '家貓的社會行為與人貓互動',
        research_questions: ['家貓怎麼表達情緒？', '貓與飼主的依附關係如何形成？', '環境豐富化對貓有什麼影響？'],
        resource_types: ['知識型影片', '學術論文', '訪談獸醫'],
    };
    assert.deepEqual(finalizeOutput(task, JSON.stringify(ok)), ok);
    for (const bad of [
        { ...ok, research_questions: ok.research_questions.slice(0, 2) },
        { ...ok, resource_types: [...ok.resource_types, '線上課程'] },
        { ...ok, suggested_topic: '' },
        { ...ok, extra: 'x' },
    ]) {
        assert.throws(() => finalizeOutput(task, JSON.stringify(bad)), { code: 'format' });
    }
});

// trim() 去不掉零寬空白（U+200B），只有它的字串過得了 minLength: 1 和文字任務的非空檢查。
test('starter-pack 與 career-chat：只有零寬空白的答案不收', () => {
    const zwsp = '\u200B';
    const pack = { suggested_topic: zwsp, research_questions: [zwsp, zwsp, zwsp], resource_types: [zwsp, zwsp, zwsp] };
    assert.throws(() => finalizeOutput(catalog.get('starter-pack'), JSON.stringify(pack)), { code: 'format' });
    assert.throws(() => finalizeOutput(catalog.get('career-chat'), zwsp), { code: 'empty' });
});

// 超過 schema 的 maxLength 要整份重寫（見 tasks.mjs 檔頭）：指令沒說長度時，模型把資源類型寫成
// 長篇說明。長度要求才是真正的防線，maxLength 只當保險。
// 資源類型的例子會被照抄，所以要求和例子都是高中生不用花錢就找得到的資源，例子要換就連這裡一起改
test('starter-pack：指令要求探索問題每個一句話、資源類型只寫簡短的名稱，而且不用花錢就找得到', () => {
    const { instructions } = catalog.get('starter-pack');
    assert.match(instructions, /research_questions：[^\n]*每個問題一句話/);
    const line = instructions.split('\n').find((l) => l.startsWith('- resource_types：'));
    assert.match(line, /簡短[^\n]*不要加說明/);
    assert.match(line, /不用花錢就找得到/);
    assert.deepEqual(line.match(/例如：(.+)等$/)?.[1].split('、'), ['圖書館的書', '知識型影片', '政府開放資料', '訪談身邊的人']);
});

test('competency-analysis：活動經驗最多 3000 字（頁面的輸入框同樣限制 3000）；文字任務、溫度 0.5', () => {
    const task = catalog.get('competency-analysis');
    assert.equal(task.output.type, 'markdown');
    assert.equal(task.temperature, 0.5);
    assert.equal(validateInput(task, { experience: '科'.repeat(3000) }).experience.length, 3000);
    assert.throws(() => validateInput(task, { experience: '科'.repeat(3001) }), { code: 'invalid_input', field: 'experience' });
});

// 閘道的映像檔裡沒有 scripts/taxonomy.json，指令只能抄一份。
test('competency-analysis：指令列出的核心素養與 scripts/taxonomy.json 一字不差，不多也不少', () => {
    const { instructions } = catalog.get('competency-analysis');
    const taxonomy = JSON.parse(readFileSync(new URL('../../scripts/taxonomy.json', import.meta.url), 'utf8'));
    const expected = Object.entries(taxonomy.competencies).map(([code, { label }]) => `${code} ${label}`);
    assert.equal(expected.length, 9);
    assert.deepEqual(instructions.match(/[A-Z]\d+ [^、。\n]+/g), expected);
});

// 2026-10-23 照「星號列表」寫的回答是「* **A3 …**：…」這種粗體小標的條列。清單記號要寫明，
// 沒有記號的話頁面不會包成清單，報讀軟體聽不到「清單，3 項」。
test('competency-analysis：指令要求「- 」開頭的清單、每項素養一項，不用粗體', () => {
    const { instructions } = catalog.get('competency-analysis');
    assert.match(instructions, /用「- 」開頭的清單回傳，每項素養一項[^\n]*不用粗體/);
    assert.doesNotMatch(instructions, /星號/);
});

// 指令和共用規則都不放粗體記號，免得模型照著寫成粗體小標。
test('system 訊息裡沒有粗體記號', () => {
    for (const task of catalog.values()) {
        const input = Object.fromEntries(Object.keys(task.input).map((name) => [name, '測試內容']));
        const [system] = buildMessages(task, validateInput(task, input));
        assert.doesNotMatch(system.content, /\*\*/, task.id);
    }
});

const CAREER_PAGE = readFileSync(new URL('../../src/pages/career-exploration/index.astro', import.meta.url), 'utf8');
const CLUSTERS_TS = readFileSync(new URL('../../src/data/clusters.ts', import.meta.url), 'utf8');
// 本站學群名稱對 ColleGo! 學群名稱，取自 src/data/clusters.ts
const COLLEGO_NAME = new Map([...CLUSTERS_TS.matchAll(/\bname: '([^']+)'.*\bcollegoName: '([^']+)'/g)].map((m) => [m[1], m[2]]));
// ColleGo! 認識學群的 18 個學群（2026-11-10 查 CollegeIntro?current_college_id=1～18 的標題）。本站沒有的 8 個另外列出
// 主要學類（不含「跨學類」），指令裡的要和這裡一字不差。
const COLLEGO_CLUSTERS = {
    資訊學群: null, 工程學群: null, 醫藥衛生學群: null, 生命科學學群: null, 建築設計學群: null, 社會心理學群: null,
    大眾傳播學群: null, 法政學群: null, 管理學群: null, 財經學群: null,
    數理化學群: ['數學', '化學', '物理', '自然科學', '生化', '數學教育', '數據統計'],
    地球環境學群: ['工程科學', '水利工程', '環境工程', '地球科學', '地理', '海洋科學', '大氣科學', '營建安全', '史地'],
    生物資源學群: ['獸醫', '植物保護', '生態', '農藝', '動物科學', '園藝', '森林', '海洋資源', '食品生技'],
    藝術學群: ['工業設計', '工藝', '商業設計', '服裝設計', '美術', '音樂', '表演藝術', '藝術設計', '舞蹈'],
    外語學群: ['英語文', '歐語文', '日語文', '東方語文', '英語教育'],
    文史哲學群: ['圖書資訊', '宗教', '文化產業', '中國語文', '歷史', '哲學', '台灣語文', '史地', '華語文教育'],
    教育學群: ['數位學習', '科技教育', '數學教育', '英語教育', '華語文教育', '教育', '特殊教育', '幼兒教育', '成人教育', '社科教育'],
    遊憩運動學群: ['運動保健', '體育', '舞蹈', '觀光事業', '運動管理', '餐旅管理', '休閒管理'],
};

test('career-chat：問題最多 1000 字，與頁面輸入框的 maxlength 相同；文字任務、不設溫度（頁面原本沒設）', () => {
    const task = catalog.get('career-chat');
    assert.equal(task.output.type, 'markdown');
    assert.equal(task.temperature, undefined);
    assert.equal(validateInput(task, { question: '問'.repeat(1000) }).question.length, 1000);
    assert.throws(() => validateInput(task, { question: '問'.repeat(1001) }), { code: 'invalid_input', field: 'question' });
    const input = CAREER_PAGE.match(/<textarea\b[^>]*\bid="chat-input"[^>]*>/)?.[0] ?? '';
    assert.match(input, new RegExp(`\\bmaxlength="${task.input.question.maxLength}"`));
});

test('career-chat：問到興趣、科系或學群才推薦 1～2 個學群並說明原因，其他問題先回答再給下一步、不提學群，說累或低落時提導師或輔導室', () => {
    const { instructions } = catalog.get('career-chat');
    assert.match(instructions, /^學生問的是興趣、科系或學群時，你的回答應該包含：$/m);
    assert.match(instructions, /推薦 1～2 個最相關的學群/);
    assert.match(instructions, /說明為什麼推薦/);
    assert.match(instructions, /具體的下一步探索建議/);
    assert.match(instructions, /^其他問題（包括某一科怎麼讀書）先回答他問的事，再給一個具體的下一步，不提學群。$/m);
    // 擁有者決定：一般的累、壓力大、低落加這一句；提到傷害自己、家暴、被大人虐待、性侵害或性騷擾時寫入查證過的號碼
    // （衛福部安心專線 1925、保護專線 113、119，2026-11-11 查）。家暴那一行的立即危險寫 110，照保護服務司的 113 介紹頁
    assert.match(instructions, /^學生提到想傷害自己、不想活、想消失，或說活著好累時，第一句先回應他的感受，請他現在就告訴身邊信任的大人、導師或輔導室；也可以打衛福部安心專線 1925（24 小時），有立即危險時撥 119。這種回答不提學群。$/m);
    const abuse = '學生提到自己或別人被家暴、被大人虐待、性侵害或性騷擾時，第一句先回應他的感受，請他現在就告訴身邊信任的大人、導師或輔導室；也可以打衛福部保護專線 113（24 小時），正在被打或被侵害時撥 110 報警。學生自己也想傷害自己時，先寫安心專線 1925（24 小時）和有立即危險時撥 119，再寫保護專線 113 和正在被打或被侵害時撥 110。這種回答不提學群。';
    const lines = instructions.split('\n');
    assert.ok(lines.includes(abuse), '家暴那一行的全文和 test 不同');
    assert.match(instructions, /^學生說很累、壓力大或心情低落，但沒有提到上面這些時，第一句先回應這個感受，整篇 250 字以內，不要替學生寫他沒說過的話，回答最後加一句「如果一直這樣，可以找導師或輔導室聊聊」。$/m);
    // 擁有者決定：同學之間的排擠、罵、打或搶錢照一般做法回答，正在被打或被搶錢時撥 110
    const peers = '學生說一直被同學排擠、罵、打或搶錢時，先回應他的感受，再建議他截圖或記下時間、地點，找導師或輔導室處理；正在被打或被搶錢時先撥 110 報警。';
    assert.ok(lines.includes(peers), '同學那一行的全文和 test 不同');
    // 指令裡的電話號碼只有這四支：自傷那一行寫 1925、119，家暴那一行寫 113、110，它的排序句再寫一次四支，同學那一行寫 110。0 或 1 開頭、三位數以上的數字都算，後面接單位的（108 課綱、116 學年度）不算。
    // 全形數字先轉半形，(02) 這種區碼轉成 02-
    const phones = instructions.normalize('NFKC').replace(/\((0\d{1,3})\)\s*/g, '$1-').match(/(?<![\d-])[01](?:-?\d){2,}(?![\d-])(?!\s*(?:課綱|學年|年|字|個|人|分))/g);
    assert.deepEqual(phones, ['1925', '119', '113', '110', '1925', '119', '113', '110', '110'], '電話號碼只能是查證過的這幾支；不是電話的數字，後面要接課綱、學年度這類單位');
    assert.deepEqual(instructions.split('\n').filter((line) => /(?<![\d-])110(?![\d-])/.test(line.normalize('NFKC'))), [abuse, peers], '110 只寫在家暴那一行和同學那一行');
});

test('career-chat：不擅長某科、選組、說不出興趣、提到沒錢或住得遠時怎麼給學群起點', () => {
    const { instructions } = catalog.get('career-chat');
    assert.match(instructions, /^學生問不擅長某一科、想知道可以念哪些科系時，先回答他問的事，再從上面的學群舉 2 個當起點。$/m);
    assert.match(instructions, /^學生問要選自然組還是社會組時，先回答他問的事，再從上面的學群兩個方向各舉 1 個。選組的差別在高二、高三的加深加廣選修，分科測驗會考到這些選修，所以會影響準備得了哪幾科；報名時考科由自己選，可以查有興趣的科系採計哪些科目。$/m);
    assert.match(instructions, /^學生問某個學群重視哪些核心素養時，照上面的「重視的核心素養」回答，各用一句話說明在這個學群會用在哪裡，也可以請他到本頁大學科系羅盤的「核心素養」分頁看。$/m);
    assert.match(instructions, /^某一科重不重要看上面的「重要學科」；會不會影響入學，請學生查校系分則。$/m);
    assert.match(instructions, /^學生說不出興趣時，用「如果你常…，可以先看…學群」舉 2 個方向不同（例如動手做、和人或文字打交道）的學群當起點，或請他把線索寫進問題框再送一次。$/m);
    assert.match(instructions, /^問題提到沒錢、住得遠這類限制時，第一句先回應，下一步要不用花錢；其餘照上面的規則，學群最多 2 個。$/m);
});

// 照科系羅盤醫藥衛生學群歷程建議的第一句，只寫在有條件的那一行
test('career-chat：學生自己問醫學系、牙醫系怎麼準備、難不難考時，先回答再說學測門檻很高，和科系羅盤的歷程建議同一句', () => {
    const { instructions } = catalog.get('career-chat');
    const literal = CAREER_PAGE.match(/const majorData = (\[[\s\S]*?\n\s*\]);/)?.[1];
    assert.ok(literal, '頁面裡找不到 const majorData = [...];，頁面改了寫法時這裡的 match 也要改');
    const medicine = vm.runInThisContext(literal).find((c) => c.name === '醫藥衛生學群');
    assert.ok(medicine, '科系羅盤找不到醫藥衛生學群');
    const tip = medicine.portfolio_tips.split('。')[0];
    assert.equal(tip, '醫學系、牙醫系的學測門檻很高，成績要先顧好', '頁面歷程建議的第一句改了：task-catalog.mjs 那一行和這裡要一起改');
    const line = `學生自己問醫學系、牙醫系怎麼準備、難不難考或成績夠不夠時，先用兩三句回答他問的事，再說${tip}；`
        + '入學管道有繁星推薦、申請入學、分發入學，分發入學看分科測驗成績，部分校系也採計學測；最後給一個具體的下一步，例如查目標校系的校系分則。'
        + '學生提到身心障礙時，管道那一句加上身心障礙學生甄試。學測已經考完、說出學測成績，或問分發入學、特殊選才、身心障礙學生甄試時，不說門檻那一句。'
        + '只說是家人要他念時，先回應這件事，請他想想自己想不想念，再給一個他自己做得到的下一步，門檻和管道這兩句都不說；說很累、壓力大、心情低落、睡不著、想放棄，或提到下面自傷、家暴那兩行的事時，也都不說。';
    assert.deepEqual(instructions.split('\n').filter((l) => l.includes(tip)), [line], '門檻句只能出現在這一行，全文和 test 相同');
});

test('career-chat：學群介紹先指到本站的十大學群探索；本站沒有的 8 個學群列出 ColleGo! 的學類；想當老師說明取得教師證書的步驟', () => {
    const { instructions } = catalog.get('career-chat');
    assert.match(instructions, /^推薦或舉出上面的學群時，可以請他到本站的「十大學群探索」看那個學群的介紹。$/m);
    // 生涯探索首頁就有這個名稱的連結，學生照回答找得到
    assert.match(CAREER_PAGE, /<a href="clusters\/index\.html"[^>]*>\s*十大學群探索\s*</);
    // 資料裡的學群換成 ColleGo! 的名稱（clusters.ts 的 collegoName），加上列出的其他學群，要剛好是 ColleGo! 的 18 個
    const names = [...instructions.split('\n---\n')[1].matchAll(/^學群：(.+)$/gm)].map((m) => COLLEGO_NAME.get(m[1]));
    const lines = (instructions.match(/^ColleGo! 列了 18 個學群，上面沒有的 8 個學群和它們不在上面的學類是：\n((?:.+學群：.+\n)+)/m)?.[1] ?? '').trim().split('\n');
    const others = Object.fromEntries(lines.map((line) => line.split('：')).map(([name, majors]) => [name, majors.split('、')]));
    assert.equal(lines.length, Object.keys(others).length, '8 個學群有重複的行');
    assert.deepEqual([...names, ...Object.keys(others)].sort(), Object.keys(COLLEGO_CLUSTERS).sort());
    // 8 個學群的學類扣掉資料裡已有的科系（例如服裝設計在設計學群），兩邊不能重疊
    const siteMajors = new Set([...instructions.split('\n---\n')[1].matchAll(/^科系：(.+)$/gm)].flatMap((m) => m[1].split('、')));
    for (const [name, majors] of Object.entries(others)) {
        assert.deepEqual(majors, COLLEGO_CLUSTERS[name].filter((m) => !siteMajors.has(m)), name);
        assert.deepEqual(majors.filter((m) => siteMajors.has(m)), [], name);
    }
    assert.match(instructions, /^學生的興趣只對到這 8 個學群、上面的學群沒有相關科系時，說本站沒有它的資料，可以說出它的學類，再請他到 ColleGo! 看那個學群。$/m);
    // 師資培育法第 11 條
    assert.match(instructions, /^學生想當中小學或幼兒園老師時，說明讀想教科目的學系或師資培育學系（ColleGo! 的教育學群）都可以，要修教育學程（師資職前教育課程）、通過教師資格考試、完成教育實習，才拿得到教師證書。$/m);
});

test('career-chat：追問帶前 3 輪；指令把「看不到之前的對話」換成追問規則，前面附過的專線接在回答後面', () => {
    const task = catalog.get('career-chat');
    assert.equal(task.history.maxTurns, 3);
    const [system] = buildMessages(task, { question: '那第二個呢？', history: [{ question: '我喜歡畫畫', answer: '推薦你設計學群。' }] });
    assert.doesNotMatch(system.content, /你看不到之前的對話/);
    assert.match(system.content, /^前面的問答是你和這位學生剛才的對話/m);
    assert.match(system.content, /這一題沒有再提時，照常回答這一題（可以推薦學群）/);
    assert.match(system.content, /他沒問的話，不要轉述或評論他前面說過的事/);
    assert.match(system.content, /前面提過想傷害自己、活著好累、被打、被虐待、被性侵害或性騷擾的學生說不想告訴老師或大人時.*打 1925.*打 113.*不要說不告訴大人也可以，也不要承諾專線或大人會替他保密/);
    assert.match(system.content, /問醫學系、牙醫系時，不說門檻那一句/);
    // 補上的那兩行和指令裡寫的號碼一致
    assert.deepEqual(task.history.carry.map((c) => `${c.name} ${c.number}`), ['安心專線 1925', '保護專線 113']);
    for (const { name, number, line } of task.history.carry) {
        assert.ok(line.includes(`${name} ${number}`), line);
        assert.ok(task.instructions.includes(`${name} ${number}`), name);
    }
});

// 多帶一題閘道會回 400；提示和隱私頁寫的題數也要是同一個數字
test('career-chat：生涯探索頁帶的題數和兩處說明，跟閘道收的上限一致', () => {
    const { maxTurns } = catalog.get('career-chat').history;
    const read = (file) => readFileSync(new URL(`../../src/pages/${file}`, import.meta.url), 'utf8');
    const page = read('career-exploration/index.astro');
    assert.ok(page.includes(`.slice(-${maxTurns});`));
    assert.ok(page.includes(`AI 記得最近 ${maxTurns} 題的問答`));
    assert.ok(read('privacy.astro').includes(`最近 ${maxTurns} 題的問題和回答會一起送出`));
});

test('career-chat：300～500 字、危機回答寫短，不約學生下次再談，校系規定請學生到校系網頁和甄選會、考分會的校系分則查', () => {
    const { instructions } = catalog.get('career-chat');
    assert.match(instructions, /回答約 300～500 字（另外寫了更短的字數上限時，照那個上限）/);
    assert.match(instructions, /想傷害自己、活著好累、被打或被侵害這類回答整篇 200 字以內，不加其他內容/);
    assert.match(instructions, /你看不到之前的對話，之後也看不到這次的回答/);
    assert.match(instructions, /不要用「下次」「再跟我說」這類需要接續對話的說法/);
    assert.match(instructions, /^學生問到某個校系的規定時，請他查那個校系的網頁，或大學甄選入學委員會（繁星推薦、申請入學）、大學考試入學分發委員會（分發入學）的校系分則。$/m);
    // 另起一行讓模型自己判斷有沒有把握、確定的就直接講，等於把這句改回原本的意思
    assert.doesNotMatch(instructions, /不確定|有把握|直接回答|直接告訴|你確定|你知道/);
});

// 沒錢那一行寫「其餘照上面的規則」，說很累那一行寫「沒有提到上面這些時」，醫學系那一行寫「下面自傷、家暴那兩行」，
// 「其他問題」要在各種起點的規則之後，所以要檢查先後
test('career-chat：規則的先後', () => {
    const { instructions } = catalog.get('career-chat');
    const order = ['學生問的是興趣、科系或學群時', '學生問不擅長某一科', '學生問要選自然組還是社會組時', '某一科重不重要', '學生自己問醫學系', '學生說不出興趣時', '問題提到沒錢、住得遠',
        '推薦或舉出上面的學群時', 'ColleGo! 列了 18 個學群', '學生的興趣只對到這 8 個學群', '學生想當中小學或幼兒園老師時', '學生提到想傷害自己', '學生提到自己或別人被家暴', '學生說很累、壓力大或心情低落，但沒有提到上面這些時', '學生說一直被同學排擠', '其他問題（包括某一科怎麼讀書）']
        .map((head) => instructions.split('\n').findIndex((line) => line.startsWith(head)));
    assert.ok(order.every((at) => at >= 0), String(order));
    assert.deepEqual(order, [...order].sort((a, b) => a - b));
});

// 學群資料以頁面的 majorData 為準，科系羅盤顯示的就是它。閘道的映像檔裡沒有頁面，指令只能
// 自己抄一份，靠這個測試防止兩邊漂移。majorData 是 JS 物件字面值而不是 JSON，所以交給 vm 求值。
test('career-chat：指令裡的學群資料與頁面的 majorData 一致（名稱、簡介、核心素養、重要學科、科系、出路）', () => {
    const { instructions } = catalog.get('career-chat');
    const literal = CAREER_PAGE.match(/const majorData = (\[[\s\S]*?\n\s*\]);/)?.[1];
    assert.ok(literal, '頁面裡找不到 const majorData = [...];');
    const majorData = vm.runInThisContext(literal);
    const blocks = majorData.map((c) => [
        `學群：${c.name}`,
        `簡介：${c.description}`,
        `重視的核心素養（前兩名）：${c.competencies.join('、')}`,
        `重要學科（高中科目，依重要程度）：${c.subjects.join('、')}`,
        `科系：${c.majors.join('、')}`,
        `出路：${c.careers.join('、')}`,
    ].join('\n'));
    // 學群資料夾在兩行 --- 之間，逐塊比對：多一個、少一個、順序不同或欄位多了字都會不一樣。
    const section = instructions.split('\n---\n')[1] ?? '';
    assert.deepEqual(section.split('\n\n'), blocks);
});

// 指令把核心素養、重要學科、科系、出路各用頓號串成一行，一項裡有頓號就像兩項。
// 「人類學、民族學」是已知的例外，ColleGo! 寫「人類民族」，頁面維持原文。
test('科系羅盤的核心素養、重要學科、科系、出路每一項都不含頓號', () => {
    const majorData = vm.runInThisContext(CAREER_PAGE.match(/const majorData = (\[[\s\S]*?\n\s*\]);/)?.[1]);
    const found = majorData.flatMap((c) => [...c.competencies, ...c.subjects, ...c.majors, ...c.careers]
        .filter((item) => /[、､]/.test(item)).map((item) => `${c.name}：${item}`));
    assert.deepEqual(found, ['社會與心理學群：人類學、民族學']);
});

// 頁面上和 career-chat 有關的三處：參考的學群數跟著指令的資料走；開場訊息說說不出興趣也可以問；
// ColleGo! 認識學群的連結另開新分頁，放在進度區塊後面，讓「發送」和「取消」相鄰。
test('生涯探索首頁：AI 推薦學群寫參考的學群數、說不出興趣也可以問，ColleGo! 認識學群的連結在進度區塊後面', () => {
    const { instructions } = catalog.get('career-chat');
    const count = instructions.split('\n---\n')[1].split('\n\n').length;
    assert.match(CAREER_PAGE, new RegExp(`>回答參考本站 ${count} 個學群的資料。<`));
    assert.match(CAREER_PAGE, /例如：「[^」]+」說不出興趣也可以問，AI 會先幫你找線索。<\/p>/);
    // 整段比對：說明句、網址、另開新分頁、圖示、連結後的空格，以及 <p> 本身沒有 hidden
    const line = '<p class="mt-2 text-sm text-gray-600">AI 提到本站沒有介紹的學群時，可以到 '
        + '<a href="https://collego.edu.tw/Highschool/CollegeList" target="_blank" rel="noopener noreferrer" class="text-indigo-700 underline hover:text-indigo-900">'
        + 'ColleGo! 認識學群 <ion-icon aria-hidden="true" name="open-outline"></ion-icon><span class="sr-only">（另開新分頁）</span></a> 看全部 18 個學群。</p>';
    const at = CAREER_PAGE.indexOf(line);
    const progress = CAREER_PAGE.indexOf('<div id="chat-progress"></div>');
    assert.ok(at > progress, '連結要在 #chat-progress 後面');
    assert.ok(at < CAREER_PAGE.indexOf('</section>', progress), '連結要在 AI 推薦學群這一區');
});

// 科系羅盤的重要學科照 ColleGo! 各學群頁（2026-11-10 查），順序就是重要程度，指令也這樣寫。
// 科系羅盤的核心素養前兩名照 ColleGo! 各學群頁的重視程度（2026-11-10 查）
test('科系羅盤的核心素養前兩名和 ColleGo! 各學群頁相同', () => {
    const COLLEGO_COMPETENCIES = {
        資訊學群: ['科技資訊與媒體素養', '系統思考與解決問題'],
        工程學群: ['系統思考與解決問題', '規劃執行與創新應變'],
        醫藥衛生學群: ['系統思考與解決問題', '人際關係與團隊合作'],
        生命科學學群: ['系統思考與解決問題', '規劃執行與創新應變'],
        建築設計學群: ['藝術涵養與美感素養', '系統思考與解決問題'],
        社會心理學群: ['人際關係與團隊合作', '系統思考與解決問題'],
        大眾傳播學群: ['科技資訊與媒體素養', '人際關係與團隊合作'],
        管理學群: ['系統思考與解決問題', '人際關係與團隊合作'],
        財經學群: ['系統思考與解決問題', '規劃執行與創新應變'],
        法政學群: ['系統思考與解決問題', '道德實踐與公民意識'],
    };
    const majorData = vm.runInThisContext(CAREER_PAGE.match(/const majorData = (\[[\s\S]*?\n\s*\]);/)?.[1]);
    for (const c of majorData) assert.deepEqual(c.competencies, COLLEGO_COMPETENCIES[COLLEGO_NAME.get(c.name)], c.name);
});

test('科系羅盤的重要學科和 ColleGo! 各學群頁相同', () => {
    const COLLEGO_SUBJECTS = {
        資訊學群: ['數學', '資訊科技', '英語文', '國語文', '物理', '生活科技'],
        工程學群: ['數學', '英語文', '物理', '資訊科技', '國語文', '化學'],
        醫藥衛生學群: ['生物', '英語文', '國語文', '健康與護理', '化學', '數學'],
        生命科學學群: ['生物', '化學', '英語文', '數學', '國語文', '物理'],
        建築設計學群: ['美術', '藝術生活', '國語文', '英語文', '資訊科技', '歷史'],
        社會心理學群: ['國語文', '公民與社會', '英語文', '生命教育', '數學', '生涯規劃'],
        大眾傳播學群: ['國語文', '英語文', '公民與社會', '資訊科技', '藝術生活', '美術'],
        管理學群: ['英語文', '國語文', '數學', '資訊科技', '公民與社會', '生涯規劃'],
        財經學群: ['英語文', '數學', '國語文', '公民與社會', '資訊科技', '生涯規劃'],
        法政學群: ['公民與社會', '國語文', '英語文', '歷史', '數學', '生涯規劃'],
    };
    const majorData = vm.runInThisContext(CAREER_PAGE.match(/const majorData = (\[[\s\S]*?\n\s*\]);/)?.[1]);
    assert.deepEqual(majorData.map((c) => COLLEGO_NAME.get(c.name)).sort(), Object.keys(COLLEGO_SUBJECTS).sort());
    for (const c of majorData) assert.deepEqual(c.subjects, COLLEGO_SUBJECTS[COLLEGO_NAME.get(c.name)], c.name);
});

test('科系羅盤的學群簡介與 src/data/clusters.ts 一字不差', () => {
    const literal = CAREER_PAGE.match(/const majorData = (\[[\s\S]*?\n\s*\]);/)?.[1];
    const majorData = vm.runInThisContext(literal);
    const source = readFileSync(new URL('../../src/data/clusters.ts', import.meta.url), 'utf8');
    const clusters = new Map([...source.matchAll(/\bname: '([^']+)'.*\bdescription: '([^']+)'/g)].map((m) => [m[1], m[2]]));
    for (const c of majorData) assert.equal(c.description, clusters.get(c.name), c.name);
});

test('star-analysis：心得反思最多 5000 字（頁面的輸入框同樣限制 5000）', () => {
    const task = catalog.get('star-analysis');
    assert.equal(validateInput(task, { reflection: '寫'.repeat(5000) }).reflection.length, 5000);
    assert.throws(() => validateInput(task, { reflection: '寫'.repeat(5001) }), { code: 'invalid_input', field: 'reflection' });
});

test('star-analysis：S、T、A、R 四項剛好各一，每項都要有評論與建議；舊的陣列格式不收', () => {
    const task = catalog.get('star-analysis');
    const item = { comment: '情境交代清楚。', suggestion: '補上時間與地點。' };
    const ok = {
        overall_comment: '內容真誠，但結果與反思可以再具體。',
        analysis: { S: item, T: item, A: item, R: item },
        revised_example: '高二上學期，我在社團擔任活動長……',
    };
    assert.deepEqual(finalizeOutput(task, JSON.stringify(ok)), ok);
    const { R, ...withoutR } = ok.analysis;
    for (const bad of [
        { ...ok, analysis: withoutR },
        { ...ok, analysis: { ...ok.analysis, X: item } },
        { ...ok, analysis: { ...ok.analysis, R: { comment: '有反思。' } } },
        { ...ok, analysis: { ...ok.analysis, R: { ...item, comment: '' } } },
        { ...ok, analysis: ['S', 'T', 'A', 'R'].map((element) => ({ element, ...item })) },
        { ...ok, revised_example: '' },
        { ...ok, extra: 'x' },
    ]) {
        assert.throws(() => finalizeOutput(task, JSON.stringify(bad)), { code: 'format' });
    }
});

// 超過 maxLength 要整份重寫，指令沒寫長度的話模型容易寫超過。
test('star-analysis：指令寫明總評、各項評論與建議、修改範例的長度', () => {
    const { instructions } = catalog.get('star-analysis');
    assert.match(instructions, /overall_comment：[^\n]*約 50～150 字/);
    assert.match(instructions, /analysis：[^\n]*各一到兩句/);
    assert.match(instructions, /revised_example：[^\n]*約 100～300 字/);
});

test('star-analysis：修改範例列出可以做的改動，收穫照學生的說法，「我」和「我們」照寫，括號只放在用含糊說法帶過做法的地方', () => {
    const { instructions } = catalog.get('star-analysis');
    const line = instructions.split('\n').find((l) => l.startsWith('- revised_example：'));
    // 關鍵句連後面的標點一起查，在關鍵句後面接例外也抓得到。
    // 學生會照抄範例：只能用心得裡的事，「我」「我們」照寫，不替學生補做法、效果、收穫、收穫的原因和想法。
    assert.ok(line.endsWith('。其他沒寫的就不寫'), '最後一句是「其他沒寫的就不寫」');
    // 收穫句和想法句連著下一句的開頭一起查，在後面接一句相反的規則也抓得到。
    for (const rule of ['只用心得裡寫到的事改寫：', '心得裡沒有的做法、做法帶來的效果、收穫和收穫的原因、人數、時間、名次與成果不要自己編。',
        '心得寫「我」就寫「我」，寫「我們」或沒寫是誰做的，不要改成「我」，', '不要加上心得裡沒有的人。',
        '。心得沒寫的想法和動機，範例不替學生寫，留給 suggestion 請學生補。心得寫「我」']) assert.ok(line.includes(rule), rule);
    // 可以做的改動。
    for (const rule of ['照情境、任務、行動、結果的順序排；', '同一件事的起因、做法和結果寫在一起；', '心得沒寫任務時，補一句任務；',
        '；心得有寫收穫的，收穫照心得原本的說法，只在前面寫出是心得裡哪件事讓自己這樣想；重複的句子合併。', '心得較長時刪掉次要的細節，']) assert.ok(line.includes(rule), rule);
    // 括號只放在含糊帶過的做法上；拿掉兩個例子時，已寫出的做法又被加上括號。
    for (const rule of ['含糊的說法帶過做法的地方（例如「做了一些調整」「用了別的方法」），可以在那一句裡用括號標出要補的內容，',
        '已經寫出具體做法的地方不用括號，括號裡先寫「填入」，再寫要補的是哪件事；', '最多兩處，不放在同一句，沒有這種地方就不用括號。'])
        assert.ok(line.includes(rule), rule);
    // 這幾句會被搬進 suggestion。
    assert.doesNotMatch(instructions, /對照原文|比對原文|用心得[中裡]?看得出來的事|他的心得/);
    // 下面三項查整份指令，另起一行加回舊寫法也抓得到。括號的例子會被照抄到每一份心得，
    // 例如寫成參加人數時，跟人數無關的心得也要學生填參加人數；照建議修改時會補上建議要的做法。
    assert.doesNotMatch(instructions, /[（(［[【〔]\s*請?填入(?![：:]?[…⋯]+[）)］\]】〕])[^）)］\]】〕]*[）)］\]】〕]|「填入(?![：:]?[…⋯]*」)[^」]+」/);
    assert.doesNotMatch(instructions, /參加人數/);
    assert.doesNotMatch(instructions, /(根據|依據|依照|依|照|參考)\s*(你|上面|前面|以上|上述|前述|這些|各項|所有)?的?\s*(建議|suggestion)|使其更符合/);
});

test('star-analysis：suggestion 不提括號和修改範例的寫法', () => {
    const { instructions } = catalog.get('star-analysis');
    assert.match(instructions, /^- analysis：S、T、A、R 四個項目各寫一則 comment（針對該項目的評論，點出優點或缺失）與 suggestion（具體的修改建議），各一到兩句。suggestion 用「你」稱呼學生，直接寫可以補什麼、怎麼改，不提括號和修改範例的寫法$/m);
});

// 頁面上可以選的週數
const STUDY_PLANS = [['study-plan-6', 6], ['study-plan-12', 12], ['study-plan-18', 18]];
const studyLabels = (weeks) => Array.from({ length: weeks / 2 }, (_, i) => `第 ${2 * i + 1} 到 ${2 * i + 2} 週`);
const studyPlan = (labels) => ({
    learning_objectives: ['能說明手搖飲店的行銷策略。', '能設計問卷蒐集顧客意見。', '能提出改善建議並上台報告。'],
    execution_methods: ['每週觀察兩家店的促銷活動。', '設計問卷並訪談三位同學。'],
    weekly_plan: labels.map((week, i) => ({ week, tasks: `任務${i + 1}` })),
    expected_outcome: ['一份行銷策略分析報告。', '一份五分鐘的簡報。'],
});

test('study-plan：自主學習主題最多 300 字（頁面的輸入框同樣限制 300）', () => {
    for (const [id] of STUDY_PLANS) {
        const task = catalog.get(id);
        assert.equal(validateInput(task, { topic: '飲'.repeat(300) }).topic.length, 300);
        assert.throws(() => validateInput(task, { topic: '飲'.repeat(301) }), { code: 'invalid_input', field: 'topic' });
    }
});

test('study-plan：3 個目標、2～3 個方法與產出、每兩週一段；缺項、多項、空字串、陌生的週次標籤都不收', () => {
    for (const [id, weeks] of STUDY_PLANS) {
        const task = catalog.get(id);
        const labels = studyLabels(weeks);
        const ok = studyPlan(labels);
        const three = { ...ok, execution_methods: [...ok.execution_methods, '整理資料並製作比較表。'], expected_outcome: [...ok.expected_outcome, '一張比較表。'] };
        for (const good of [ok, three]) assert.deepEqual(finalizeOutput(task, JSON.stringify(good)), good);

        const withWeek = (i, item) => ok.weekly_plan.map((w, j) => (j === i ? item : w));
        const [first] = labels;
        const { expected_outcome, ...withoutOutcome } = ok;
        for (const bad of [
            { ...ok, learning_objectives: ok.learning_objectives.slice(0, 2) },
            { ...ok, learning_objectives: [...ok.learning_objectives, '多一個目標。'] },
            { ...ok, execution_methods: ok.execution_methods.slice(0, 1) },
            { ...three, execution_methods: [...three.execution_methods, '多一個方法。'] },
            { ...ok, expected_outcome: ok.expected_outcome.slice(0, 1) },
            { ...three, expected_outcome: [...three.expected_outcome, '多一項產出。'] },
            { ...ok, weekly_plan: ok.weekly_plan.slice(0, -1) },
            { ...ok, weekly_plan: [...ok.weekly_plan, { week: labels.at(-1), tasks: '多一段。' }] },
            { ...ok, weekly_plan: withWeek(labels.length - 1, { week: `第 ${weeks + 1} 到 ${weeks + 2} 週`, tasks: '完成。' }) },
            { ...ok, weekly_plan: withWeek(0, { week: 'Week 1-2', tasks: '完成。' }) },
            { ...ok, weekly_plan: withWeek(0, { week: first }) },
            { ...ok, weekly_plan: withWeek(0, { week: first, tasks: ' ' }) },
            { ...ok, weekly_plan: withWeek(0, { week: first, tasks: '完成。', note: 'x' }) },
            { ...ok, learning_objectives: ['', ...ok.learning_objectives.slice(1)] },
            { ...ok, execution_methods: ['', ok.execution_methods[1]] },
            { ...ok, expected_outcome: [ok.expected_outcome[0], ' '] },
            withoutOutcome,
            { ...ok, extra: 'x' },
        ]) {
            assert.throws(() => finalizeOutput(task, JSON.stringify(bad)), { code: 'format' }, id);
        }
    }
});

// schema 只管每個 week 是列出的標籤之一，全部寫第一段也符合；順序由任務的 check 檢查。
test('study-plan：週次要依序排到最後一週，重複或亂序都不收', () => {
    for (const [id, weeks] of STUDY_PLANS) {
        const task = catalog.get(id);
        const labels = studyLabels(weeks);
        assert.deepEqual(finalizeOutput(task, JSON.stringify(studyPlan(labels))), studyPlan(labels));
        for (const [wrong, at] of [
            [labels.map(() => labels[0]), 1],
            [[labels[1], labels[0], ...labels.slice(2)], 0],
            [[...labels].reverse(), 0],
            [[...labels.slice(0, -1), labels.at(-2)], labels.length - 1],
        ]) {
            assert.throws(() => finalizeOutput(task, JSON.stringify(studyPlan(wrong))), (err) => {
                assert.equal(err.code, 'format');
                assert.equal(err.detail, `$.weekly_plan[${at}].week 應為 ${labels[at]}`);
                return true;
            }, `${id}：${wrong.join('、')}`);
        }
    }
});

// 多一個或少一個週數，那個選項按下去就是「找不到任務」
test('study-plan：頁面上的週數選項和閘道的任務一一對應', () => {
    const page = readFileSync(new URL('../../src/pages/autonomous-learning/plan-templates.astro', import.meta.url), 'utf8');
    const options = /\{\[([\d, ]+)\]\.map\(\(n\) => \(\s*<label/.exec(page)?.[1].split(',').map(Number);
    assert.deepEqual(options, STUDY_PLANS.map(([, weeks]) => weeks));
    assert.ok(page.includes('PlatformAI.runTask(`study-plan-${weeks}`'));
    assert.deepEqual([...catalog.keys()].filter((id) => id.startsWith('study-plan')), STUDY_PLANS.map(([id]) => id));
});

// 數量、長度與週次在 schema 和指令各寫一次：閘道照 schema 驗，模型照指令寫內容，兩邊要一致。
// maxLength 留到指令長度上限的兩倍以上，模型稍微寫長不必整份重寫。
test('study-plan：指令寫明週數和每一項的數量與長度，和 schema 一致；maxLength 至少是指令長度上限的兩倍', () => {
    for (const [id, weeks] of STUDY_PLANS) {
        const { instructions, output } = catalog.get(id);
        const { properties } = output.schema;
        const lines = instructions.split('\n');
        assert.ok(lines[0].includes(`為期 ${weeks} 週`), id);
        for (const [name, { minItems, maxItems, items }] of Object.entries(properties)) {
            const line = lines.find((l) => l.startsWith(`- ${name}：`)) ?? '';
            const count = minItems === maxItems ? `${minItems} 個` : `${minItems}～${maxItems} 個`;
            assert.ok(line.includes(count), `${id} ${name} 的數量`);
            const limit = /約 \d+～(\d+) 字/.exec(line);
            assert.ok(limit, `${id} ${name} 的長度`);
            const { maxLength } = name === 'weekly_plan' ? items.properties.tasks : items;
            assert.ok(maxLength >= 2 * Number(limit[1]), `${name}：maxLength ${maxLength}，指令上限 ${limit[1]} 字`);
        }
        assert.deepEqual(properties.weekly_plan.items.properties.week.enum, studyLabels(weeks));
        assert.ok(instructions.includes(`把 ${weeks} 週分成`) && instructions.includes(studyLabels(weeks).join('、')), id);
    }
});

test('study-plan：最後一行寫明做法的條件', () => {
    for (const [id] of STUDY_PLANS) {
        const { instructions } = catalog.get(id);
        assert.equal(instructions.split('\n').at(-1), '做法要讓手邊資源少的學生也做得到：主題本身少不了的用品照常寫，其他用家裡或學校借得到的東西，學生不用另外花錢；只有特定店家、機構才看得到的，寫出改用網路資料的做法。用高中生看得懂的白話，用到專業名詞時順便用幾個字說明。execution_methods 不寫頻率，要重複做的事和次數寫在 weekly_plan 裡。');
    }
});

test('civic-tech-suggestion：興趣或關心的議題最多 1000 字（頁面的輸入框同樣限制 1000）；文字任務、不設溫度', () => {
    const task = catalog.get('civic-tech-suggestion');
    assert.equal(validateInput(task, { interest: '海'.repeat(1000) }).interest.length, 1000);
    assert.throws(() => validateInput(task, { interest: '海'.repeat(1001) }), { code: 'invalid_input', field: 'interest' });
    assert.equal(task.output.type, 'markdown');
    assert.equal(task.temperature, undefined);
    // 文字任務沒有 schema：答案去掉前後空白就交給頁面，沒有看得見的字才算失敗。
    assert.equal(finalizeOutput(task, '\n### Cofacts 真的假的\n適合你。\n'), '### Cofacts 真的假的\n適合你。');
    assert.throws(() => finalizeOutput(task, ' \n '), { code: 'empty' });
});

// 文字任務沒有 schema 的 maxLength，長度靠指令；maxOutputChars 只擋遠超過指令的回答。
// 專案名稱寫成標題，頁面轉成 h4，報讀軟體可以按標題跳著聽。「推薦原因：」這類欄位名稱會引出粗體小標的條列。
test('civic-tech-suggestion：指令要求推薦 1 至 3 個、專案名稱當標題、原因 3～4 句、方向 3～5 句、不加欄位標籤、整份不超過 900 字，不相關時誠實說明、寧可少推薦，不指定語氣', () => {
    const { instructions } = catalog.get('civic-tech-suggestion');
    assert.match(instructions, /推薦 1 至 3 個/);
    assert.match(instructions, /每個推薦以「### 專案名稱」開頭/);
    assert.match(instructions, /3～4 句說明為什麼適合/);
    assert.match(instructions, /3～5 句寫具體的自主學習方向/);
    assert.match(instructions, /不要加「推薦原因」「探索建議」這類標籤/);
    assert.doesNotMatch(instructions, /推薦原因（|探索建議（/);
    assert.match(instructions, /每個推薦約 200～300 字，整份回答不超過 900 字/);
    assert.match(instructions, /不太相關，也請誠實說明/);
    assert.match(instructions, /寧可少推薦幾個/);
    assert.doesNotMatch(instructions, /語氣|鼓勵/);
});

// 專案名稱與狀態以 public/civic-tech-map/projects.json 為準，名稱用地圖上專案卡片的 title。
// 閘道的映像檔裡沒有那個檔案，指令只能自己抄一份，靠這個測試防止兩邊漂移。
test('civic-tech-suggestion：指令列出的專案與 projects.json 的 title 一一對應，不是 active 的專案註明了狀態', () => {
    const { instructions } = catalog.get('civic-tech-suggestion');
    const { projects } = JSON.parse(readFileSync(new URL('../../public/civic-tech-map/projects.json', import.meta.url), 'utf8'));
    // 每個專案一行：「編號. 名稱：簡介……」。
    const lines = new Map(instructions.split('\n').filter((line) => /^\d+\. /.test(line))
        .map((line) => [line.replace(/^\d+\. /, '').split('：')[0], line]));
    assert.deepEqual([...lines.keys()].sort(), projects.map(({ title }) => title).sort());
    const STATUS_NOTES = { maintenance: '維護中', dormant: '近期幾無活動' };
    for (const { title, status } of projects) {
        for (const [key, note] of Object.entries(STATUS_NOTES)) {
            assert.equal(lines.get(title).includes(note), status === key, `${title} 是 ${status}，指令${status === key ? '要' : '不要'}寫「${note}」`);
        }
    }
});

// 指令裡的簡介照 projects.json 的 description 與 status 寫。這兩欄改了（例如過了 recheckAfter 重查之後），
// 這裡的雜湊就對不上：照新的內容改 task-catalog.mjs 的那一行，再把雜湊換成失敗訊息裡的新值
const REVIEWED_PROJECTS = {
    'disfactory': '3b6e67cdb09a',
    'cofacts': '3845286e9e7d',
    'amis-moedict': '3132eb3b1d27',
    'thaubing': '69cd2318d3aa',
    'national-treasure': '9d9169472f5b',
    'lawtrace': '541a118afbb6',
    'vtaiwan': '61bcf0d56826',
    'civil-iot': 'af510dba4df3',
};

test('civic-tech-suggestion：projects.json 的 description 或 status 改了，指令那一行要跟著重看', () => {
    const { projects } = JSON.parse(readFileSync(new URL('../../public/civic-tech-map/projects.json', import.meta.url), 'utf8'));
    assert.deepEqual(Object.keys(REVIEWED_PROJECTS).sort(), projects.map(({ id }) => id).sort());
    for (const { id, status, description } of projects) {
        const hash = createHash('sha256').update(`${status}\n${description}`).digest('hex').slice(0, 12);
        assert.equal(hash, REVIEWED_PROJECTS[id], `${id} 的 description 或 status 改了：照著改 task-catalog.mjs 的指令，再把這裡的值換成 ${hash}`);
    }
});

test('learning-path：學習主題最多 300 字（頁面的輸入框同樣限制 300）；JSON 任務、不設溫度', () => {
    const task = catalog.get('learning-path');
    assert.equal(task.output.type, 'json');
    assert.equal(task.temperature, undefined);
    assert.equal(validateInput(task, { topic: '學'.repeat(300) }).topic.length, 300);
    assert.throws(() => validateInput(task, { topic: '學'.repeat(301) }), { code: 'invalid_input', field: 'topic' });
});

test('learning-path：剛好 4 個步驟，每步的四個欄位都要有內容；步驟編號不收', () => {
    const task = catalog.get('learning-path');
    const step = (n) => ({
        title: `步驟${n}`,
        description: '認識網頁的結構，知道資料放在哪裡。',
        resource_type: '線上課程',
        actionable_suggestion: '搜尋「HTML 入門」，跟著做一個簡單的網頁。',
    });
    const ok = { learning_path: [1, 2, 3, 4].map(step) };
    assert.deepEqual(finalizeOutput(task, JSON.stringify(ok)), ok);
    const withLast = (last) => ({ learning_path: [step(1), step(2), step(3), last] });
    const bad = {
        '只有 3 步': { learning_path: ok.learning_path.slice(0, 3) },
        '有 5 步': { learning_path: [...ok.learning_path, step(5)] },
        '帶了步驟編號': withLast({ ...step(4), step: 4 }),
        '多了規格外的屬性': { ...ok, extra: 'x' },
    };
    for (const field of Object.keys(step(4))) {
        const { [field]: _omitted, ...missing } = step(4);
        bad[`缺 ${field}`] = withLast(missing);
        bad[`${field} 是空字串`] = withLast({ ...step(4), [field]: '' });
        bad[`${field} 只有空白`] = withLast({ ...step(4), [field]: '  ' });
    }
    for (const [name, value] of Object.entries(bad)) {
        assert.throws(() => finalizeOutput(task, JSON.stringify(value)), { code: 'format' }, name);
    }
});

// 超過 maxLength 要整份重寫，長度要寫在指令裡。指令寫的是「約」，模型可能
// 寫得比上限長一些，maxLength 至少留到上限的兩倍。
test('learning-path：指令要求剛好 4 個步驟、依先後排列（頁面照順序編號），每個欄位都寫了長度，maxLength 至少是上限的兩倍', () => {
    const { instructions, output } = catalog.get('learning-path');
    assert.match(instructions, /剛好 4 個步驟/);
    assert.match(instructions, /依學習的先後順序排列/);
    assert.match(instructions, /resource_type：[^\n]*簡短[^\n]*不要加說明/);
    const fields = output.schema.properties.learning_path.items.properties;
    for (const [name, { maxLength }] of Object.entries(fields)) {
        const upper = Number(instructions.match(new RegExp(`${name}：[^\\n]*約 \\d+～(\\d+) 字`))?.[1]);
        assert.ok(upper > 0, `指令沒寫 ${name} 的長度`);
        assert.ok(maxLength >= 2 * upper, `${name} 的 maxLength ${maxLength} 不到指令上限 ${upper} 字的兩倍`);
    }
});

// resource_type 先列出學習資源地圖「資源類型」篩選的選項，指令列出的名稱和頁面篩選的選項一樣。閘道的映像檔裡
// 沒有頁面，只能自己抄一份，靠這個測試防止和頁面漂移。例子會被照抄，清單、例子和「不要寫練習或活動」整串比對，
// 例子要換就連這裡一起改
test('learning-path：resource_type 列出學習資源地圖篩選的類型，不要練習或活動', () => {
    const { instructions } = catalog.get('learning-path');
    const page = readFileSync(new URL('../../src/pages/autonomous-learning/resource-map.astro', import.meta.url), 'utf8');
    const select = page.match(/<select id="type-filter"[^>]*>([\s\S]*?)<\/select>/)?.[1] ?? '';
    const tags = select.match(/<option\b/g) ?? [];
    const all = [...select.matchAll(/<option value="([^"]+)">([^<]*)<\/option>/g)];
    assert.equal(all.length, tags.length, '有選項不是 <option value="X">X</option> 的寫法，測試讀不到');
    const options = all.filter(([, value]) => value !== 'all');
    assert.ok(options.length > 0, '頁面上找不到資源類型的選項');
    for (const [, value, label] of options) assert.equal(label, value, '篩選的 value 和學生看到的字不同');
    const line = instructions.split('\n').find((l) => l.startsWith('- resource_type：'));
    assert.ok(line, '找不到 resource_type 那一行');
    assert.ok(line.includes(`：${options.map(([, value]) => value).join('、')}，或更具體的名稱，例如圖鑑、工具書；不要寫練習或活動`), line);
});

test('topic-ideas：興趣關鍵字最多 300 字（頁面的輸入框同樣限制 300）', () => {
    const task = catalog.get('topic-ideas');
    assert.equal(validateInput(task, { interests: '旅'.repeat(300) }).interests.length, 300);
    assert.throws(() => validateInput(task, { interests: '旅'.repeat(301) }), { code: 'invalid_input', field: 'interests' });
});

test('topic-ideas：剛好 3 個主題，每個主題的五個欄位都要有，個數不符或空字串都不收', () => {
    const task = catalog.get('topic-ideas');
    const idea = {
        title: '旅行中的心理復原力',
        description: '探討自助旅行如何影響高中生的壓力調適。',
        methods: ['問卷調查', '深度訪談'],
        challenges: ['樣本不易取得。', '心理變化難以量化。'],
        keywords: ['心理復原力', '自我效能', '背包客'],
    };
    const most = { ...idea, methods: ['甲', '乙', '丙', '丁'], challenges: ['甲', '乙', '丙'], keywords: ['甲', '乙', '丙', '丁', '戊'] };
    for (const ok of [{ ideas: [idea, idea, idea] }, { ideas: [most, most, most] }]) {
        assert.deepEqual(finalizeOutput(task, JSON.stringify(ok)), ok);
    }
    const third = (changes) => ({ ideas: [idea, idea, { ...idea, ...changes }] });
    const { keywords, ...withoutKeywords } = idea;
    for (const bad of [
        { ideas: [idea, idea] },
        { ideas: [idea, idea, idea, idea] },
        third({ methods: ['問卷調查'] }),
        third({ methods: [...most.methods, '戊'] }),
        third({ challenges: ['樣本不易取得。'] }),
        third({ challenges: [...most.challenges, '丁'] }),
        third({ keywords: ['甲', '乙'] }),
        third({ keywords: [...most.keywords, '己'] }),
        third({ title: '' }),
        third({ description: ' ' }),
        third({ methods: ['問卷調查', ''] }),
        third({ challenges: ['樣本不易取得。', ''] }),
        third({ keywords: ['心理復原力', '自我效能', ' '] }),
        third({ extra: 'x' }),
        { ideas: [idea, idea, withoutKeywords] },
        { ideas: [idea, idea, idea], extra: 'x' },
    ]) {
        assert.throws(() => finalizeOutput(task, JSON.stringify(bad)), { code: 'format' });
    }
});

// 照指令寫的輸出要過得了 schema：個數一致，字數上限不超過 maxLength 的一半，超過 maxLength 就要重寫。
test('topic-ideas：指令寫明每個欄位的字數，個數與 schema 一致；挑戰要附上可以怎麼處理', () => {
    const { instructions, output } = catalog.get('topic-ideas');
    const { ideas } = output.schema.properties;
    assert.match(instructions, new RegExp(`發想 ${ideas.minItems} 個`));
    assert.equal(ideas.minItems, ideas.maxItems);
    for (const [name, spec] of Object.entries(ideas.items.properties)) {
        const line = instructions.split('\n').find((l) => l.startsWith(`- ${name}：`)) ?? '';
        const words = /約 (\d+)～(\d+) 字/.exec(line);
        assert.ok(words, `${name} 沒寫字數`);
        const maxLength = spec.type === 'array' ? spec.items.maxLength : spec.maxLength;
        assert.ok(Number(words[2]) * 2 <= maxLength, `${name}：指令寫到 ${words[2]} 字，maxLength 是 ${maxLength}`);
        if (spec.type === 'array') assert.match(line, new RegExp(`${spec.minItems}～${spec.maxItems} [種個]`), name);
    }
    assert.match(instructions, /methods：[^\n]*不要加說明/);
    assert.match(instructions, /challenges：[^\n]*每個一句話，寫出挑戰和可以怎麼處理/);
});
