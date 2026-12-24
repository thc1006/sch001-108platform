/**
 * 閘道的兩道限制，以及上游卡住時的斷路器（Breaker）。
 *
 * SlotGate 管全站同時進行的任務數與排隊上限。WinLab 的 qwen3.8-flash-next 每個人同時只收
 * 1 個請求（同一人的所有 key 合計），超過回 429；預設只放 1 個（LLM_CONCURRENCY），其他人
 * 排隊。排隊滿了直接拒絕，不讓請求無限堆積：xhigh 一個任務可能要一兩分鐘，排得太長前端
 * 只會等到逾時。（同一個帳號的其他服務在用時，或換版時新舊兩個 pod 重疊時，上游會回 429，
 * 續寫引擎等一下重送。）
 *
 * ClientLimiter 管每個用戶端（IP）的速率與佔用量。同一間教室的學生通常共用學校的
 * 對外 IP，所以「同時進行數」只在名額已滿、新請求必須排隊時才檢查：GPU 有空就讓
 * 大家用，忙的時候才不讓一個來源把隊伍佔滿。真正保護 GPU 的是 SlotGate。
 *
 * 刻意接受的取捨：兩個來源就能佔滿全部名額與隊伍（預設 1 + 4，每個來源最多 4），
 * 第三個來源只會拿到 503。沒有身分驗證的公開服務，依來源的限制本來就擋不住握有多個 IP
 * 的人，把 CLIENT_MAX_INFLIGHT 壓得更低只會先傷到共用 NAT 的整班學生。
 *
 * 名額空出來時先給進行中任務最少的來源（剛結束的那個任務也算），一樣多的才照到達順序。只照到達順序的話，佔滿名額的
 * 來源只要隨時排著幾個請求，每個名額空出來都由它自己接手，別人排到逾時。這只決定排隊的人誰
 * 先輪到：名額沒滿時請求直接開始，閘道閒著時一個來源就能拿走全部名額，每個佔到任務結束。
 * 它佔住的名額最晚在任務的時限（tasks.mjs 的 timeoutMs，沒設就是 LLM_TASK_TIMEOUT_MS）內
 * 空出來，時限比 QUEUE_TIMEOUT_MS 長的任務，排隊的人會先逾時。次數上限（RATE_LIMIT_MAX）只計
 * 開始的任務，任務一長就擋不住這種佔法。
 */
import { isIP } from 'node:net';

export class LimitError extends Error {
    /**
     * @param {string} code  busy（排隊已滿或等太久）| rate_limited | too_many_inflight | aborted
     * @param {number} [retryAfter] 建議幾秒後再試
     */
    constructor(code, message, retryAfter) {
        super(message);
        this.name = 'LimitError';
        this.code = code;
        this.retryAfter = retryAfter;
    }
}

export class SlotGate {
    /**
     * @param {{concurrency: number, maxQueue: number, queueTimeoutMs: number}} options
     */
    constructor({ concurrency, maxQueue, queueTimeoutMs }) {
        this.concurrency = concurrency;
        this.maxQueue = maxQueue;
        this.queueTimeoutMs = queueTimeoutMs;
        this.inflight = 0;
        this.waiters = []; // 依到達順序：{ key, position, grant, onPosition, cleanup }
        this.running = new Map(); // 來源 → 進行中的任務數
    }

    get stats() {
        return { inflight: this.inflight, queued: this.waiters.length };
    }

    /** 名額全滿：新請求要嘛排隊、要嘛（隊伍也滿）被拒 */
    get saturated() {
        return this.inflight >= this.concurrency;
    }

    /**
     * 申請一個名額。排隊已滿時「同步」回傳 null，呼叫端才能在開始串流之前直接回 503；
     * 否則回傳 { queued, position, ready }：ready 兌現成 release()，用完一定要呼叫（重複呼叫無害）。
     * 排隊中的人離開（signal 中止）或等超過 queueTimeoutMs，ready 會以 LimitError 拒絕並讓出位置。
     *
     * 初始名次放在回傳值的 position（1 = 下一個就輪到），而不是同步呼叫 onPosition：
     * 呼叫端這時通常還沒開始串流，同步通知會被丟掉。onPosition 只通知之後的名次變動，
     * 而且它丟的例外會被吞掉：通知失敗不能讓 release() 跟著失敗、把名額卡死。
     * key 是來源（限流用的鍵），決定名額空出來時先給誰（見 #order）。名次依當下的順序算，
     * 進行中任務比較少的來源後來排進隊伍時，會排到前面，其他人的名次跟著往後。
     *
     * @param {{signal?: AbortSignal, onPosition?: (position: number) => void, key?: string}} [options]
     * @returns {{queued: boolean, position: number, ready: Promise<() => void>} | null}
     */
    tryEnter({ signal, onPosition, key = '' } = {}) {
        if (signal?.aborted) return { queued: false, position: 0, ready: handled(Promise.reject(new LimitError('aborted', '請求已取消'))) };
        if (this.inflight < this.concurrency) {
            this.inflight++;
            return { queued: false, position: 0, ready: Promise.resolve(this.#releaser(key)) };
        }
        if (this.waiters.length >= this.maxQueue) return null;
        const waiter = { key, position: 0, onPosition };
        const ready = new Promise((resolve, reject) => {
            const leave = (err) => {
                const i = this.waiters.indexOf(waiter);
                if (i === -1) return; // 已經輪到或已經離開
                this.waiters.splice(i, 1);
                waiter.cleanup();
                reject(err);
                this.#announcePositions();
            };
            const timer = setTimeout(
                () => leave(new LimitError('busy', `排隊超過 ${this.queueTimeoutMs}ms`, 30)),
                this.queueTimeoutMs,
            );
            // 排隊的計時器不該讓程序撐著不結束：正在服務的連線本來就會讓程序活著
            timer.unref();
            const onAbort = () => leave(new LimitError('aborted', '排隊中取消'));
            signal?.addEventListener('abort', onAbort, { once: true });
            waiter.cleanup = () => {
                clearTimeout(timer);
                signal?.removeEventListener('abort', onAbort);
            };
            waiter.grant = () => {
                waiter.cleanup();
                resolve(this.#releaser(key));
            };
            this.waiters.push(waiter);
        });
        this.#announcePositions(waiter);
        return { queued: true, position: waiter.position, ready: handled(ready) };
    }

    #releaser(key) {
        this.running.set(key, (this.running.get(key) ?? 0) + 1);
        let released = false;
        return () => {
            if (released) return;
            released = true;
            // 扣掉自己之前先挑下一位。先扣的話，只有一個名額時沒有任何進行中的任務，就退回照到達順序
            const next = this.#order()[0];
            const left = this.running.get(key) - 1;
            if (left > 0) this.running.set(key, left);
            else this.running.delete(key);
            if (next) {
                // 名額直接轉給下一位，inflight 不變
                this.waiters.splice(this.waiters.indexOf(next), 1);
                next.grant();
                this.#announcePositions();
            } else {
                this.inflight--;
            }
        };
    }

    // 輪到的順序：進行中任務最少的來源優先，一樣多的照到達順序（sort 是穩定的）
    #order() {
        const running = (waiter) => this.running.get(waiter.key) ?? 0;
        return [...this.waiters].sort((a, b) => running(a) - running(b));
    }

    // 名次改變的人才通知；fresh 是剛排進來的，名次放在 tryEnter 的回傳值
    #announcePositions(fresh) {
        this.#order().forEach((waiter, i) => {
            if (waiter.position === i + 1) return;
            waiter.position = i + 1;
            if (waiter === fresh) return;
            try {
                waiter.onPosition?.(waiter.position);
            } catch {
                // 見 tryEnter 的說明
            }
        });
    }
}

// 呼叫端晚一點才 await 也不會變成 unhandledRejection（Node 預設會讓程序結束）；
// 回傳的仍是原本那個 promise，await 照樣收到拒絕
function handled(promise) {
    promise.catch(() => {});
    return promise;
}

/**
 * Breaker 是上游卡住時的斷路器。WinLab 收了連線卻一直不回標頭時，每個任務都要等滿閒置逾時
 * （LLM_IDLE_TIMEOUT_MS）才失敗，排隊的人一批接一批跟著等。連續 failures 個任務連上游的回應標頭
 * 都沒等到就逾時（卡住），就斷開 openMs：這段期間新任務直接回忙線，不佔名額。時間到了只放一個
 * 任務去試，收到回應標頭就恢復，又卡住就再斷開。429、401、連不上本來就馬上失敗，不算；收到標頭
 * 之後才停住的（例如代理只送 SSE 註解）也不算，交給閒置逾時。onChange({ state, failures? }) 在
 * 斷開與恢復時各呼叫一次。
 */
export class Breaker {
    constructor({ failures = 2, openMs = 30_000, now = () => performance.now(), onChange = () => {} } = {}) {
        this.failures = failures;
        this.openMs = openMs;
        this.now = now;
        this.onChange = onChange;
        this.count = 0;           // 連續幾個任務卡住
        this.openUntil = null;    // 斷開到什麼時候；null 是正常
        this.trial = null;        // 斷開的時間過了、去試的那個任務（enter() 回傳的物件），還沒結束
    }

    /** 現在要擋下新任務嗎：要的話回傳建議等待的秒數，否則 0 */
    wait() {
        if (this.openUntil === null) return 0;
        const left = this.openUntil - this.now();
        if (left > 0) return Math.ceil(left / 1000);
        return this.trial ? Math.ceil(this.openMs / 1000) : 0;
    }

    /**
     * 任務要開始呼叫上游時呼叫。要擋就丟 LimitError。斷開的時間過了的第一個任務去試，回傳代表它的
     * 物件，其他回傳 null；結束時交給 finish()
     */
    enter() {
        const wait = this.wait();
        if (wait) throw new LimitError('busy', '上游沒有回應，暫停送出新任務', wait);
        if (this.openUntil === null) return null;
        this.trial = {};
        return this.trial;
    }

    /** 收到上游的回應標頭。回傳清掉之前的卡住次數，給 refused() 放回去 */
    success() {
        const cleared = this.count;
        this.count = 0;
        if (this.openUntil !== null) {
            this.openUntil = null;
            this.trial = null;
            this.onChange({ state: 'closed' });
        }
        return cleared;
    }

    /**
     * 收到 429：上游有回應，只是還沒收下。斷開後去試的任務收到它就恢復，其他任務排得進來；
     * 卡住的次數不清。restore：串流裡才回 429 時，把同一個請求的 success() 清掉的次數放回去
     */
    refused(restore = 0) {
        this.count = Math.max(this.count, restore);
        if (this.openUntil === null) return;
        this.openUntil = null;
        this.trial = null;
        this.onChange({ state: 'closed' });
    }

    /**
     * 任務結束。trial 是 enter() 的回傳值：恢復之後又斷開時，去試的已經換成別的任務，舊的結束不影響它。
     * hung：連回應標頭都沒等到就逾時
     */
    finish(trial, hung) {
        if (trial && trial === this.trial) this.trial = null;
        if (!hung) return;
        this.count++;
        if (this.count < this.failures || (this.openUntil !== null && this.openUntil > this.now())) return;
        this.openUntil = this.now() + this.openMs;
        this.onChange({ state: 'open', failures: this.count });
    }
}

// 'a.b.c.d' → 32 位元無號整數；不是 IPv4 就回傳 null
function ipv4ToInt(address) {
    const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(address);
    if (!m) return null;
    const parts = m.slice(1).map(Number);
    if (parts.some((p) => p > 255)) return null;
    return ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
}

// 合法的 IPv6 位址（isIP 已驗過）展開成 8 個 16 位元整數；結尾可以是內嵌的 IPv4
function expandIPv6(address) {
    let text = address;
    const v4 = /(\d+\.\d+\.\d+\.\d+)$/.exec(text);
    if (v4) {
        const n = ipv4ToInt(v4[1]);
        text = `${text.slice(0, -v4[1].length)}${(n >>> 16).toString(16)}:${(n & 0xffff).toString(16)}`;
    }
    const [head, tail] = text.split('::');
    const headParts = head ? head.split(':') : [];
    const tailParts = tail ? tail.split(':') : [];
    const zeros = tail === undefined ? [] : Array(8 - headParts.length - tailParts.length).fill('0');
    return [...headParts, ...zeros, ...tailParts].map((part) => parseInt(part, 16));
}

// 帶埠、方括號、zone id 的寫法先剝掉，剝完不是 IP 就回傳 null。只看前 100 個字元。isIP 收任何字元的
// zone id，含冒號的會被 expandIPv6 當成位址的一組，所以 % 之後全部剝掉
function parseAddress(address) {
    let raw = String(address || '').trim().slice(0, 100);
    const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(raw);
    if (bracketed) raw = bracketed[1];
    else if (/^\d{1,3}(\.\d{1,3}){3}:\d+$/.test(raw)) raw = raw.slice(0, raw.lastIndexOf(':'));
    raw = raw.replace(/%.*$/s, '');
    const version = isIP(raw);
    if (version === 4) return { v4: raw };
    return version === 6 ? { groups: expandIPv6(raw) } : null;
}

// IPv6 位址裡用戶端的 IPv4（32 位元無號整數）：IPv4 對應位址、6to4（2002::/16）、Teredo（2001:0::/32，
// 最後 32 位元逐位元反相）。都不是就回傳 null
function embeddedIPv4(groups) {
    const join = (hi, lo) => ((hi << 16) | lo) >>> 0;
    if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) return join(groups[6], groups[7]);
    if (groups[0] === 0x2002) return join(groups[1], groups[2]);
    if (groups[0] === 0x2001 && groups[1] === 0) return join(groups[6] ^ 0xffff, groups[7] ^ 0xffff);
    return null;
}

const intToIPv4 = (n) => [n >>> 24, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff].join('.');

// IPv6 的前 bits 位元寫成「2001:db8:1:2::/64」：寫到涵蓋 bits 的那一組，後面的位元補 0
function ipv6Prefix(groups, bits) {
    const used = Math.ceil(bits / 16);
    const kept = groups.slice(0, used).map((g, i) => {
        const left = bits - i * 16;
        return (left >= 16 ? g : g & (0xffff << (16 - left))).toString(16);
    });
    return `${kept.join(':')}${used < 8 ? '::' : ''}/${bits}`;
}

/**
 * 把用戶端位址正規化成限流用的鍵。
 *   - IPv4 原樣；任何寫法的 IPv4 對應位址（::ffff:a.b.c.d、::ffff:cb00:7105、0:0:0:0:0:ffff:…）還原成 IPv4
 *   - IPv6 取前 v6Prefix 位元（預設 /64，AI_V6_PREFIX）：一個用戶通常握有整段 /64，只看完整位址的話
 *     換個位址就繞過限制。握有 /56、/48 的用戶仍可輪流換用不同的 /64；改取更大的前綴，又會把同一家
 *     ISP 的不同用戶併成一個桶。預設維持 /64，GPU 不被吃光靠的是 SlotGate
 *   - 6to4（2002::/16）取內嵌的 IPv4：一個 IPv4 位址就握有整段 2002:a.b.c.d::/48，取 /64 的話
 *     可以換出 65536 個桶。Teredo（2001:0::/32）同理，用戶端的 IPv4 是最後 32 位元逐位元反相
 *   - 帶埠、方括號、zone id 的寫法先剝掉；剝完仍不是 IP 就一律歸到 'invalid'
 *     （鍵的長度因此有上限，偽造的怪值也不會各自成為一個桶）
 */
export function clientKey(address, v6Prefix = 64) {
    const ip = parseAddress(address);
    if (!ip) return 'invalid';
    if (ip.v4) return ip.v4;
    const v4 = embeddedIPv4(ip.groups);
    return v4 === null ? ipv6Prefix(ip.groups, v6Prefix) : intToIPv4(v4);
}

const ipv6ToBigInt = (groups) => groups.reduce((n, g) => (n << 16n) | BigInt(g), 0n);
const maskIPv4 = (n, bits) => (bits === 0 ? 0 : (n & (0xffffffff << (32 - bits))) >>> 0);
const maskIPv6 = (n, bits) => n & (((1n << BigInt(bits)) - 1n) << BigInt(128 - bits));

const MAPPED = 0xffffn << 32n;
const MAX_IPV6 = (1n << 128n) - 1n;

/**
 * parseCidr 把「位址」或「位址/前綴長度」解析成 { v6, bits, base, hostBits }，寫錯回傳 null。base 是前綴
 * 以外清成 0 的位址：IPv4 是 32 位元整數，IPv6 是 BigInt；hostBits 表示寫的位址在前綴之後還有 1。
 * ::ffff:a.b.c.d/(96+n) 換成 IPv4 的 a.b.c.d/n，跟 clientKey 一樣把它當成 IPv4。不收 zone id、方括號與埠
 */
export function parseCidr(text) {
    const m = /^([0-9A-Fa-f.:]+)(?:\/(\d{1,3}))?$/.exec(String(text).trim());
    const version = m ? isIP(m[1]) : 0;
    if (!version) return null;
    let v6 = version === 6;
    let bits = m[2] === undefined ? (v6 ? 128 : 32) : Number(m[2]);
    if (bits > (v6 ? 128 : 32)) return null;
    let n = v6 ? ipv6ToBigInt(expandIPv6(m[1])) : ipv4ToInt(m[1]);
    if (v6 && bits >= 96 && n >> 32n === 0xffffn) {
        [v6, bits, n] = [false, bits - 96, Number(n & 0xffffffffn)];
    }
    const base = v6 ? maskIPv6(n, bits) : maskIPv4(n, bits);
    return { v6, bits, base, hostBits: base !== n };
}

/** formatCidr 把 parseCidr 的結果寫回「位址/前綴長度」 */
export function formatCidr({ v6, bits, base }) {
    if (!v6) return `${intToIPv4(base)}/${bits}`;
    const groups = Array.from({ length: 8 }, (_, i) => Number((base >> BigInt(112 - i * 16)) & 0xffffn));
    return ipv6Prefix(groups, bits);
}

/**
 * coversAllIPv4 判斷範圍是否涵蓋所有的 IPv4：IPv4 的 /0，或包含 ::ffff:0:0/96 的 IPv6 範圍（::/0、::/80 這類）。
 * 封鎖清單不收這種範圍，寫錯一個字就會擋掉所有的 IPv4 來源
 */
export function coversAllIPv4(range) {
    if (!range.v6) return range.bits === 0;
    return range.bits <= 96 && maskIPv6(MAPPED, range.bits) === range.base;
}

/**
 * blockRangeProblem 回傳封鎖清單不收這個範圍的原因，收的話回傳 null：all-ipv4（coversAllIPv4）、
 * too-broad（比 IPv4 /8、IPv6 /16 大）、host-bits（前綴之後還有 1，多半是前綴長度寫錯）
 */
export function blockRangeProblem(range) {
    if (coversAllIPv4(range)) return 'all-ipv4';
    if (range.bits < (range.v6 ? 16 : 8)) return 'too-broad';
    return range.hostBits ? 'host-bits' : null;
}

/**
 * sourcePrefix 把用戶端位址縮短成 USAGE 記的網段：IPv4（含 clientKey 取出的內嵌 IPv4）取 /24，IPv6 取 /48，
 * v6Prefix 比 48 短時照它。寫出來的網段要能貼進 AI_BLOCK_SOURCES：會涵蓋所有 IPv4 的（::1 這類位址的
 * ::/48）每次加長 16 位元，到不涵蓋為止。不是 IP 的回傳 'invalid'
 */
export function sourcePrefix(address, v6Prefix = 64) {
    const ip = parseAddress(address);
    if (!ip) return 'invalid';
    const v4 = ip.v4 ? ipv4ToInt(ip.v4) : embeddedIPv4(ip.groups);
    if (v4 !== null) return `${intToIPv4(maskIPv4(v4, 24))}/24`;
    const n = ipv6ToBigInt(ip.groups);
    let bits = Math.min(48, v6Prefix);
    while (coversAllIPv4({ v6: true, bits, base: maskIPv6(n, bits) })) bits += 16;
    return ipv6Prefix(ip.groups, bits);
}

/**
 * createSourceMatcher 回傳「這個用戶端位址在不在 cidrs 裡」的判斷（AI_BLOCK_SOURCES）。位址照 clientKey
 * 剝掉埠與 zone id。IPv4 的範圍比對 IPv4 位址，以及 IPv6 位址裡 clientKey 也會取出的用戶端 IPv4（IPv4 對應
 * 位址、6to4、Teredo）；IPv6 的範圍比對原本的 IPv6 位址。寫錯或 blockRangeProblem 不收的項目丟例外
 */
export function createSourceMatcher(cidrs) {
    // 遮罩先算好，每個請求不必再建 BigInt
    const ranges = cidrs.map((cidr) => {
        const range = parseCidr(cidr);
        if (!range || blockRangeProblem(range)) throw new Error(`不合法的 CIDR：${cidr}`);
        return { ...range, mask: range.v6 ? maskIPv6(MAX_IPV6, range.bits) : maskIPv4(0xffffffff, range.bits) };
    });
    const v4 = ranges.filter((r) => !r.v6);
    const v6 = ranges.filter((r) => r.v6);
    return (address) => {
        const ip = parseAddress(address);
        if (!ip) return false;
        const four = ip.v4 ? ipv4ToInt(ip.v4) : embeddedIPv4(ip.groups);
        if (four !== null && v4.some((r) => ((four & r.mask) >>> 0) === r.base)) return true;
        if (ip.v4) return false;
        const six = ipv6ToBigInt(ip.groups);
        return v6.some((r) => (six & r.mask) === r.base);
    };
}

/**
 * 「這個連線來源是不是我們信任的代理」的判斷，例如 createProxyMatcher(['10.42.0.1/32'])。
 * 只支援 IPv4（k3s 的 pod 網段與本機都是），IPv4 對應的 IPv6 位址（::ffff:a.b.c.d）先還原。
 * CIDR 寫錯時丟例外：設定錯了應該在啟動時就知道，而不是默默變成「誰都不信任」。
 */
export function createProxyMatcher(cidrs) {
    const ranges = cidrs.map((cidr) => {
        const [ip, bitsText = '32', extra] = String(cidr).trim().split('/');
        const base = ipv4ToInt(ip);
        const bits = /^\d{1,2}$/.test(bitsText) ? Number(bitsText) : NaN;
        if (base === null || extra !== undefined || !(bits >= 0 && bits <= 32)) throw new Error(`不合法的 IPv4 CIDR：${cidr}`);
        const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
        return { base: (base & mask) >>> 0, mask };
    });
    return (address) => {
        const value = ipv4ToInt(String(address || '').replace(/^::ffff:/i, ''));
        return value !== null && ranges.some((r) => ((value & r.mask) >>> 0) === r.base);
    };
}

export class ClientLimiter {
    /**
     * @param {{windowMs: number, max: number, maxInflight: number, maxClients?: number, now?: () => number}} options
     * now 預設用單調時鐘：系統校時（時鐘回撥）不會讓窗口錯亂、紀錄卡在「未來」清不掉
     */
    constructor({ windowMs, max, maxInflight, maxClients = 50_000, now = () => performance.now() }) {
        this.windowMs = windowMs;
        this.max = max;
        this.maxInflight = maxInflight;
        this.maxClients = maxClients;
        this.now = now;
        this.clients = new Map(); // key → { hits: number[], inflight: number }
    }

    /**
     * 只查不記：這個來源在窗口內的次數已經用完就丟 rate_limited，否則什麼都不做（不建立紀錄、
     * 不調整清除順序）。讀 body 之前先擋，已經被限流的來源就不必再替它收 body、解析、驗證。
     */
    check(key) {
        const entry = this.clients.get(key);
        if (!entry) return;
        const t = this.now();
        this.#expire(entry, t);
        if (entry.hits.length >= this.max) throw this.#rateLimited(entry, t);
    }

    /**
     * 檢查並登記一次請求。不通過丟 LimitError；被拒絕的請求不計入次數，免得被擋的人越試越久。
     * wouldQueue：名額已滿、這個請求得排隊。只有這時才檢查同一來源的佔用量。
     * 通過就回傳 { done, refund }（都可以重複呼叫）：
     *   done()    任務結束時呼叫，歸還佔用量
     *   refund()  這次請求最後沒用到 GPU（排隊已滿、排到逾時、排隊中離開或關機，或上游在第一個 token
     *             之前就回忙線、連不上、逾時，或回了錯誤頁、看不懂的串流）時呼叫，把次數退回去
     */
    admit(key, { wouldQueue = true } = {}) {
        const t = this.now();
        let entry = this.clients.get(key);
        if (entry) {
            // 重新插入，Map 的順序就是最近使用的順序，超量時從最舊的開始清
            this.clients.delete(key);
        } else {
            entry = { hits: [], inflight: 0 };
        }
        this.clients.set(key, entry);
        this.#expire(entry, t);

        if (wouldQueue && entry.inflight >= this.maxInflight) {
            this.#evict();
            throw new LimitError('too_many_inflight', `名額已滿時同一來源最多佔用 ${this.maxInflight} 個`, 10);
        }
        if (entry.hits.length >= this.max) {
            this.#evict();
            throw this.#rateLimited(entry, t);
        }
        entry.hits.push(t);
        entry.inflight++;
        this.#evict();
        let finished = false;
        let refunded = false;
        return {
            done: () => {
                if (finished) return;
                finished = true;
                entry.inflight--;
            },
            refund: () => {
                if (refunded) return;
                refunded = true;
                // hits 依時間排序；從後面找，通常就是最後一筆
                const i = entry.hits.lastIndexOf(t);
                if (i !== -1) entry.hits.splice(i, 1);
            },
        };
    }

    // 窗口外的紀錄移掉（hits 依時間排序）
    #expire(entry, t) {
        while (entry.hits.length && entry.hits[0] <= t - this.windowMs) entry.hits.shift();
    }

    #rateLimited(entry, t) {
        // 過期的紀錄已經移掉，這裡算出來至少 1 秒
        const retryAfter = Math.ceil((entry.hits[0] + this.windowMs - t) / 1000);
        return new LimitError('rate_limited', `每 ${this.windowMs}ms 最多 ${this.max} 次`, retryAfter);
    }

    // 記錄的用戶端太多（例如大量偽造來源）時，從最久沒出現的開始清掉沒有進行中任務的
    #evict() {
        if (this.clients.size <= this.maxClients) return;
        for (const [key, entry] of this.clients) {
            if (this.clients.size <= this.maxClients) break;
            if (entry.inflight === 0) this.clients.delete(key);
        }
    }

    // 定期清掉窗口內已經沒有紀錄、也沒有進行中任務的用戶端
    sweep() {
        const t = this.now();
        for (const [key, entry] of this.clients) {
            this.#expire(entry, t);
            if (entry.hits.length === 0 && entry.inflight === 0) this.clients.delete(key);
        }
    }
}
