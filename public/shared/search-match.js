/**
 * 清單頁搜尋框的比對：「臺」和「台」當成同一個字，全形當成半形，不分大小寫。
 * 用空白分開的詞要全部出現，順序不限。
 */
(function (global) {
    function fold(text) {
        return String(text).normalize('NFKC').toLowerCase().replace(/臺/g, '台');
    }
    // 回傳判斷函式：被搜尋的文字含有 query 的每一個詞就是符合；query 是空的一律符合
    function matcher(query) {
        var words = fold(query).split(/\s+/).filter(Boolean);
        return function (text) {
            var haystack = fold(text);
            return words.every(function (word) { return haystack.indexOf(word) !== -1; });
        };
    }
    global.SiteSearch = { matcher: matcher };
})(window);
