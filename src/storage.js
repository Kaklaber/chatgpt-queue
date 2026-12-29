/* Per-conversation persistence. Uses the extension storage API when it exists
 * (Firefox: browser.storage returns promises, Chrome: chrome.storage may take a
 * callback) and falls back to memory so the same code can be exercised outside
 * an extension host. */
var FQ_STORAGE = (function () {
  'use strict';

  var PREFIX = 'fq:v1:';
  var UI_KEY = PREFIX + 'ui';
  var memory = new Map();
  var chains = new Map();
  var FAILED = {};                  // a read the browser refused
  var PAGE = Math.random().toString(36).slice(2, 10); // this page load only
  var STARTED = Date.now();

  /* One operation at a time per key, in the order they were asked for. */
  function serial(key, task) {
    var result = (chains.get(key) || Promise.resolve()).then(task);
    var settled = result.then(function () {}, function () {});
    chains.set(key, settled);
    // Do not keep a chain per conversation visited for the page lifetime.
    settled.then(function () { if (chains.get(key) === settled) chains.delete(key); });
    return result;
  }

  function extensionApi() {
    try {
      if (typeof browser !== 'undefined' && browser && browser.storage && browser.storage.local) {
        return browser.storage.local;
      }
      if (typeof chrome !== 'undefined' && chrome && chrome.storage && chrome.storage.local) {
        return chrome.storage.local;
      }
    } catch (error) {
      /* Fall through to memory. */
    }
    return null;
  }

  /* Calls a storage method that may be promise-based, callback-based or both.
   * The callback is always passed; whichever channel answers first wins.
   * `failed`, when given, is the answer for a call that was rejected. */
  function invoke(method, argument, fallback, failed) {
    return new Promise(function (resolve) {
      var store = extensionApi();
      if (!store || typeof store[method] !== 'function') {
        resolve(fallback);
        return;
      }
      var settled = false;
      // A storage call that never answers must not wedge loading, the lease
      // or every later save behind it: it counts as refused.
      var timer = setTimeout(function () { fail(); }, 5000);
      function done(value) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value === undefined ? fallback : value);
      }
      function fail() {
        done(failed === undefined ? fallback : failed);
      }
      function callback(value) {
        if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.lastError) fail();
        else done(value);
      }
      var result;
      try {
        result = store[method](argument, callback);
      } catch (error) {
        try {
          result = store[method](argument);
        } catch (error2) {
          fail();
          return;
        }
      }
      if (result && typeof result.then === 'function') {
        result.then(function (value) { done(value); }, fail);
      }
    });
  }

  function read(key) {
    return invoke('get', key, undefined, FAILED).then(function (values) {
      // Unreadable is not the same as empty.
      if (values === FAILED) throw new Error('storage read failed');
      if (values && typeof values === 'object' && key in values) return values[key];
      // With real storage, a missing key is gone: our old copy must not return.
      if (!extensionApi() && memory.has(key)) return memory.get(key);
      return undefined;
    });
  }

  function write(key, value) {
    var payload = {};
    payload[key] = value;
    // Resolves false when the browser refused to store it.
    return invoke('set', payload, true, false).then(function (ok) {
      if (ok !== false) memory.set(key, value);
      return ok;
    });
  }

  function remove(key) {
    memory.delete(key);
    return invoke('remove', key, true, false);
  }

  /* Which browser profile *and container* this page belongs to. Firefox
   * partitions localStorage per container, so a queue created in one container
   * is never picked up by another container's session (different account, same
   * conversation URL would otherwise share a queue). */
  var deviceCache = null;
  var deviceFallback = false; // localStorage refused: identity is per-page

  function device() {
    if (deviceCache) return deviceCache;
    var value = '';
    try {
      var key = PREFIX + 'device';
      value = window.localStorage.getItem(key) || '';
      if (!value) {
        value = 'd' + Math.random().toString(36).slice(2, 10);
        window.localStorage.setItem(key, value);
        // Two tabs on a fresh profile can both generate one: adopt the
        // stored value if another tab's write landed after ours, so the
        // tabs converge on one identity instead of sharing nothing.
        value = window.localStorage.getItem(key) || value;
      }
    } catch (error) {
      // Private mode / blocked storage: fall back to a session-only
      // identity. Queues then do not survive a reload and tabs do not
      // share a lease, so the engine warns instead of failing silently.
      deviceFallback = true;
      value = 's' + Math.random().toString(36).slice(2, 10);
    }
    deviceCache = value;
    return value;
  }

  /* One tab identity, kept across reloads. It sits in sessionStorage only while
   * no page is running, because a duplicated tab copies sessionStorage and must
   * not inherit the identity of a tab that is still alive. */
  var tabCache = null;

  function tabId() {
    if (tabCache) return tabCache;
    var key = PREFIX + 'tab';
    try {
      tabCache = window.sessionStorage.getItem(key);
      window.sessionStorage.removeItem(key);
      window.addEventListener('pagehide', function () {
        try { window.sessionStorage.setItem(key, tabCache); } catch (error) { /* ignore */ }
      });
      window.addEventListener('pageshow', function () {
        try { window.sessionStorage.removeItem(key); } catch (error) { /* ignore */ }
      });
    } catch (error) {
      /* No sessionStorage: a fresh identity per page. */
    }
    if (!tabCache) tabCache = 't' + Math.random().toString(36).slice(2, 8);
    return tabCache;
  }

  function scopeKey(scope) {
    return PREFIX + 'queue:' + device() + ':' + scope;
  }

  /* Only one tab may drain a conversation: two tabs on the same chat would
   * otherwise both send the same messages. The holder renews the lease; anyone
   * else waits until it expires (closed tab, crashed tab, backgrounded tab). */
  function leaseKey(scope) {
    return PREFIX + 'lease:' + device() + ':' + scope;
  }

  function claim(scope, tab, ttl) {
    var key = leaseKey(scope);
    return serial(key, function () { return claimOnce(key, tab, ttl, false); });
  }

  function claimOnce(key, tab, ttl, retried) {
    var started = Date.now();
    return read(key).then(function (current) {
      // Frozen between read and write: the snapshot is stale and writing
      // over a successor's live lease would make both tabs senders.
      if (Date.now() - started > 1000) {
        return retried ? { mine: false, failed: true } : claimOnce(key, tab, ttl, true);
      }
      var now = Date.now();
      var holder = current && current.tab;
      var live = !!holder && current.expires > now && current.expires < now + 60000;
      // Our identity, but renewed by another page since this one began: a
      // duplicated tab.
      var clone = live && holder === tab && !!current.page &&
        current.page !== PAGE && current.at > STARTED;
      if (live && (holder !== tab || clone)) return { mine: false, owner: String(holder) };
      return write(key, { tab: tab, page: PAGE, at: now, expires: now + ttl }).then(function (ok) {
        if (ok === false) return { mine: false, failed: true };
        // Always look again shortly, renewals too: a delayed write can
        // land after a successor claimed and verified, and both tabs
        // would then believe the lease is theirs. A vanished record is
        // not ownership either.
        return new Promise(function (resolve) { setTimeout(resolve, 100); })
          .then(function () { return read(key); })
          .then(function (after) {
            var mine = !!after && after.tab === tab && after.page === PAGE;
            return { mine: mine, owner: mine ? tab : String(after && after.tab || ''),
              expires: mine ? now + ttl : 0 };
          });
      });
    });
  }

  function release(scope, tab) {
    var key = leaseKey(scope);
    return serial(key, function () {
      return read(key).then(function (current) {
        // Only a lease still running is surely still ours when the remove lands.
        if (current && current.tab === tab && current.page === PAGE &&
            // Longer than the 5s storage timeout: a slow remove must not
            // land after expiry and delete a successor's lease.
            current.expires - Date.now() > 6000) return remove(key);
        return undefined;
      });
    }).catch(function () { /* It expires by itself. */ });
  }

  /* The tab whose lease is still running, or ''. */
  function holder(scope) {
    var key = leaseKey(scope);
    return serial(key, function () {
      return read(key).then(function (current) {
        var now = Date.now();
        return current && current.expires > now && current.expires < now + 60000
          ? String(current.tab || '') : '';
      });
    });
  }

  function parse(value) {
    if (!value || typeof value !== 'object') return null;
    var seen = Object.create(null);
    var stamp = function (v) {
      var n = Number(v);
      return isFinite(n) && n > 0 && n < Date.now() + 86400000 ? n : 0;
    };
    var items = (Array.isArray(value.items) ? value.items : []).filter(function (item) {
      return item && typeof item.text === 'string' && item.text.trim().length > 0;
    }).map(function (item, index) {
      return {
        // A corrupt id gets a stable one: regenerating per parse duplicated
        // it. The generated id must pass the same validator (the hash's ':'
        // separator did not, so the id shifted with the index on reload),
        // and reserved names misbehave as plain-object keys.
        // Any inherited Object name (toString, hasOwnProperty, ...) reads
        // as already-deleted in plain-object maps and must not survive.
        id: typeof item.id === 'string' && item.id.length <= 128 &&
            /^[\w:-]+$/.test(item.id) && !({}[item.id])
          ? item.id
          : 'fq-corrupt-' + FQ_UTIL.hash(item.text).replace(':', '-') + '-' + index,
        text: item.text,
        rev: stamp(item.rev),
        mark: stamp(item.mark), // when "in flight or not" was last decided
        // The tab it was queued in: new chats in all tabs share one record.
        // Unknown (saved by an old version) is nobody's, not the last writer's.
        owner: typeof item.owner === 'string' && item.owner.length <= 128 ? item.owner : '',
        // Delivery baselines from the sending tab, so a takeover can tell
        // "already in the chat" from an identical older message.
        baseline: typeof item.baseline === 'number' && isFinite(item.baseline) && item.baseline >= 0
          ? item.baseline : undefined,
        ownBaseline: typeof item.ownBaseline === 'number' && isFinite(item.ownBaseline) && item.ownBaseline >= -1
          ? item.ownBaseline : undefined,
        status: 'pending',
        // A send that was in flight when the page went away is never
        // retried automatically: resending could duplicate the message.
        wasSending: item.status === 'sending' || item.status === 'unconfirmed',
        unsure: item.status === 'unconfirmed' // its sender gave up waiting
      };
    }).filter(function (item) {
      if (seen[item.id]) return false;
      seen[item.id] = true;
      return true;
    });
    return {
      items: items,
      paused: value.paused === true,
      reason: typeof value.reason === 'string' && value.reason.length <= 64 ? value.reason : null,
      pausedAt: stamp(value.pausedAt),
      orderedAt: stamp(value.orderedAt),
      unverified: value.unverified === true,
      checkAt: stamp(value.checkAt),
      // Bounded like record() writes them: one huge tombstone list would
      // be rewritten on every save and wedge the queue on quota.
      removed: (Array.isArray(value.removed) ? value.removed : []).filter(function (id) {
        return typeof id === 'string' && id.length <= 128 && /^[\w:-]+$/.test(id) && !({}[id]);
      }).slice(-500),
      tab: value.tab || '',
      // Same-machine tabs share a clock: a future write time is corrupt
      // and would make every later save look stale to the adopt guard.
      updatedAt: Math.min(stamp(value.updatedAt), Date.now())
    };
  }

  function load(scope) {
    var key = scopeKey(scope);
    return serial(key, function () { return read(key).then(parse); });
  }

  /* Reports queues written by *other* tabs, so no tab works from a stale copy. */
  function watch(listener) {
    var events = null;
    try {
      var api = typeof browser !== 'undefined' && browser && browser.storage ? browser :
        (typeof chrome !== 'undefined' ? chrome : null);
      events = api && api.storage && api.storage.onChanged;
    } catch (error) {
      events = null;
    }
    if (!events) return;
    var prefix = scopeKey('');
    events.addListener(function (changes, area) {
      if (area && area !== 'local') return;
      Object.keys(changes).forEach(function (key) {
        var value = changes[key].newValue;
        if (key.indexOf(prefix) !== 0 || !value || value.writer === PAGE) return;
        listener(key.slice(prefix.length), parse(value));
      });
    });
  }

  function record(state) {
    return {
      writer: PAGE,
      tab: tabId(),
      items: state.items.map(function (item) {
        return { id: item.id, text: item.text, rev: item.rev || 0,
          mark: item.mark || 0,
          baseline: typeof item.baseline === 'number' ? item.baseline : undefined,
          ownBaseline: typeof item.ownBaseline === 'number' ? item.ownBaseline : undefined,
          owner: typeof item.owner === 'string' ? item.owner : tabId(),
          status: item.wasSending ? (item.unsure ? 'unconfirmed' : 'sending') : item.status };
      }),
      paused: state.paused === true,
      reason: state.reason || null,
      pausedAt: state.pausedAt || 0,
      orderedAt: state.orderedAt || 0,
      unverified: state.unverified === true,
      checkAt: state.checkAt || 0,
      removed: (state.removed || []).slice(-500),
      updatedAt: Date.now()
    };
  }

  /* Read, change, write. `change` gets the stored queue (or null) and returns
   * the new one, or null to leave it alone. Resolves null when nothing was
   * written, false when the write failed. */
  function update(scope, change) {
    var key = scopeKey(scope);
    return serial(key, function () { return updateOnce(key, change, false); });
  }

  function updateOnce(key, change, retried) {
    var started = Date.now();
    return read(key).then(function (value) {
      // Frozen between read and write: merging from the stale snapshot
      // and stamping it fresh would resurrect what another tab deleted.
      if (Date.now() - started > 1000) {
        return retried ? false : updateOnce(key, change, true);
      }
      var next = change(parse(value));
      if (!next) return null;
      var rec = record(next);
      return write(key, rec).then(function (ok) {
        return ok === false ? false : rec.updatedAt;
      });
    });
  }

  function save(scope, state) {
    if (!scope) return Promise.resolve();
    return update(scope, function () { return state; });
  }

  function drop(scope) {
    return remove(scopeKey(scope));
  }

  function loadUi() {
    return read(UI_KEY).then(function (value) {
      return value && typeof value === 'object' ? value : { collapsed: false };
    }, function () {
      return { collapsed: false };
    });
  }

  function saveUi(value) {
    return write(UI_KEY, value);
  }

  return {
    load: load,
    save: save,
    update: update,
    drop: drop,
    loadUi: loadUi,
    saveUi: saveUi,
    device: device,
    deviceFallback: function () { return deviceFallback; },
    tabId: tabId,
    claim: claim,
    holder: holder,
    release: release,
    watch: watch
  };
})();
