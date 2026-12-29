/* Small, dependency-free helpers. */
var FQ_UTIL = (function () {
  'use strict';

  function id() {
    return 'fq-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
  }

  /* Comparison form for message text: whitespace and exotic spaces collapse,
   * so a message matches the same text after ChatGPT re-renders it. */
  function normalize(text) {
    // NFC first: decomposed accents (macOS input) must match the page's
    // precomposed rendering, or delivery proof and readback both fail.
    return String(text == null ? '' : text).normalize('NFC')
      .replace(/\r\n?/g, '\n')
      // Every Unicode space except the newline itself, as flatten() sees it:
      // an enumerated list missed en/em spaces from PDF/Word paste and the
      // composer readback then failed on text written correctly.
      .replace(/[^\S\n]+/g, ' ')
      .replace(/\s*\n\s*/g, '\n')
      .trim();
  }

  /* Same, flattened to a single line, for haystack searches. */
  function flatten(text) {
    return normalize(text).replace(/\s+/g, ' ');
  }

  var WORD = /[\p{L}\p{M}\p{N}_]/u;

  /* Neighbours by code point: half of a surrogate pair is not a letter. */
  function before(text, index) {
    return Array.from(text.slice(Math.max(0, index - 2), Math.max(0, index))).pop() || '';
  }

  function at(text, index) {
    var code = text.codePointAt(index);
    return code === undefined ? '' : String.fromCodePoint(code);
  }

  /* Whole-word matches only: a queued "yes" must not be found inside "eyes". */
  function occurrences(haystack, needle) {
    if (!needle) return 0;
    var count = 0;
    var index = 0;
    for (;;) {
      index = haystack.indexOf(needle, index);
      if (index === -1) return count;
      var end = index + needle.length;
      // Also for a needle that ends in punctuation: "C++" is not in "C++17".
      // A joining punctuation mark is not a boundary either: "version 2" is
      // not in "version 2.5", "cat" is not in "cat's", "hi" not in "hi-there".
      var joiner = /[.,:'\u2019\/-]/;
      var headJoin = index > 1 && joiner.test(before(haystack, index)) &&
        WORD.test(before(haystack, index - 1)) && WORD.test(at(needle, 0));
      var tailJoin = joiner.test(at(haystack, end)) && WORD.test(at(haystack, end + 1)) &&
        WORD.test(before(needle, needle.length));
      if (headJoin || tailJoin ||
          WORD.test(before(haystack, index)) || WORD.test(at(haystack, end))) {
        index += 1;
        continue;
      }
      count += 1;
      index = end;
    }
  }

  function hash(text) {
    var value = 2166136261;
    for (var i = 0; i < text.length; i += 1) {
      value ^= text.charCodeAt(i);
      value = Math.imul(value, 16777619);
    }
    return (value >>> 0).toString(36) + ':' + text.length;
  }

  function now() {
    return Date.now();
  }

  function truncate(text, limit) {
    var value = String(text == null ? '' : text);
    return value.length > limit ? value.slice(0, limit) + '…' : value;
  }

  function throttle(fn, wait) {
    var last = 0;
    var timer = null;
    var pending = null; // latest trailing call: earlier ones are superseded
    return function () {
      var remaining = wait - (Date.now() - last);
      // A backwards clock makes remaining huge: due now, not in an hour.
      if (remaining <= 0 || remaining > wait) {
        if (timer) { clearTimeout(timer); timer = null; }
        pending = null;
        last = Date.now();
        fn.apply(this, arguments);
      } else {
        pending = [this, arguments];
        if (!timer) {
          timer = setTimeout(function () {
            timer = null;
            last = Date.now();
            var call = pending;
            pending = null;
            if (call) fn.apply(call[0], call[1]);
          }, remaining);
        }
      }
    };
  }

  function nextFrame() {
    return new Promise(function (resolve) {
      setTimeout(resolve, 0);
    });
  }

  return {
    id: id,
    normalize: normalize,
    flatten: flatten,
    occurrences: occurrences,
    hash: hash,
    now: now,
    truncate: truncate,
    throttle: throttle,
    nextFrame: nextFrame
  };
})();
