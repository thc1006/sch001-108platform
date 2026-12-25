/**
 * 追問用的簽章。閘道不存對話：done 事件附上這一輪問答的簽章，下一題由瀏覽器帶回問答與簽章。
 * 只收這台閘道簽過的回答，客戶端不能自己寫一段「AI 剛剛說過」。要模型照抄一句話，拿到的回答一樣會
 * 簽；簽章也不綁對話和順序。
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * @param {string} secret  WinLab 的 key。簽章金鑰由它衍生，換版或重啟後，之前的簽章仍然有效
 */
export function createHistorySigner(secret) {
    const key = createHmac('sha256', secret).update('sch001 history v1').digest();
    const sign = (taskId, question, answer) =>
        createHmac('sha256', key).update(JSON.stringify([taskId, question, answer])).digest('base64url');
    const verify = (taskId, question, answer, signature) => {
        const expected = Buffer.from(sign(taskId, question, answer));
        const given = Buffer.from(signature);
        return given.length === expected.length && timingSafeEqual(given, expected);
    };
    return { sign, verify };
}
