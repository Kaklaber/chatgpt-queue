/* Queue engine: owns the state machine that decides when a queued message may
 * be sent. It never overwrites a draft and never sends twice. */
var FQ_ENGINE = (function () {
  'use strict';

  var U = FQ_UTIL;
  var D = FQ_DOM;
  var S = FQ_STORAGE;
  var P = FQ_PANEL;
  var X = FQ_STRUCTURE;

  var VERSION = '1.8.18';

  /* Timings, in milliseconds. Overridable through window.__FQ_CONFIG before
   * the content script runs; the test harness uses that to run fast. */
  var config = {
    TICK_MS: 1000,
    MIN_GAP_MS: 1000,
    QUEUE_BEAT_MS: 1000,
    SENT_LINGER_MS: 20000,
    BUSY_WINDOW_MS: 2500,
    MIN_TURN_MS: 1500,      // let ChatGPT start the turn before judging it
    SETTLE_MS: 2500,        // transcript quiet time that means "finished"
    REPLY_WAIT_MS: 60000,   // no reply evidence at all after this: pause
    SEND_CONFIRM_MS: 45000, // the message must show up within this window
    SEND_BUTTON_WAIT_MS: 1500, // React may enable the send button a beat later
    ENTER_WAIT_MS: 1200,    // let Enter take effect before pressing anything else
    LATE_CONFIRM_MS: 3000,  // confirmed this late, the answer may already be in
    MISSING_GRACE_MS: 2500,
    RETRY_MS: 3000,
    MAX_TRIES: 5
  };
  if (typeof window !== 'undefined' && window.__FQ_CONFIG) {
    Object.keys(window.__FQ_CONFIG).forEach(function (key) {
      if (key in config) config[key] = window.__FQ_CONFIG[key];
    });
  }

  var REASONS = {
    error: 'A reply ended in an error. Resume when the conversation is healthy again.',
    'usage-limit': 'ChatGPT reported a usage limit. Resume when it resets.',
    stopped: 'You stopped a reply. Resume when you want the queue to continue.',
    'missing-composer': 'The message box could not be found (selector problem). Nothing will be sent.',
    'send-button': 'ChatGPT would not accept the message. It is still in the queue: press Resume to try again.',
    'write-failed': 'The message could not be placed in the message box without risking your draft.',
    unconfirmed: 'The message was submitted but never appeared in the chat. Check the conversation before resuming.',
    'no-reply': 'No reply arrived for the last message, so the queue stopped instead of stacking more.',
    restored: 'Restored after a reload while a message was in flight. Check the chat, then resume.',
    manual: 'Paused.',
    moved: 'This may not be the chat that was just started. Check it, delete any queued message ' +
      'already in it, then resume.'
  };

  var REPLY_MARGIN = 40; // characters of page chrome that are not an answer
  var SAVE_WARNING = 'The queue could not be saved: a reload could lose or repeat messages.';

  var DEBUGGABLE = { 'missing-composer': 1, 'send-button': 1, 'write-failed': 1, unconfirmed: 1 };

  var state = {
    scope: null,
    items: [],
    paused: false,
    reason: null,
    collapsed: false,
    chipOnly: true,
    addEpoch: 0,         // bumps on every genuine chat change, not on promotion
    addEpochAt: 0,       // when it last bumped: older Add text is the old chat's
    toggledAt: 0,        // when the user last opened or folded the panel
    nextSendAt: 0,
    sentLog: [],
    passive: false,
    leaseAt: 0,
    userTurns: 0,
    warning: '',
    busy: false,
    awaitTurn: false,
    sawReply: false,
    sentAt: 0,
    lastSendAt: 0,
    replyBaseline: 0,
    answersAtSend: 0,
    lastTickAt: 0,
    wakeAt: 0,           // last wake from a freeze: busy evidence, not transcript evidence
    leaseConfirmedAt: 0,
    leaseExpiresAt: 0,
    lastTranscriptKey: '',
    transcriptSeen: false,
    lastChangeAt: 0,
    missingSince: 0,
    hold: '',
    retryNote: '',
    direct: false,
    sendIcon: '',
    debug: '',
    status: '',
    note: '',
    loading: true,       // the stored queue has not arrived yet
    loadFailed: false,   // and reading it has failed: still trying
    leaseScope: null,    // conversation this tab is confirmed to be sending
    gone: Object.create(null), // ids sent or deleted here: a stale copy must not revive them
    late: null,          // another tab's save that arrived while loading
    pausedAt: 0,         // when `paused` was last decided: the newer one wins
    orderedAt: 0,        // when the queue was last reordered: likewise
    switchedAt: 0,       // when this address's queue began to load
    switchedRealAt: 0,   // same, never freeze-shifted: compared to stored times
    elsewhere: false,    // another tab is at work on this conversation
    sendScope: null,     // where the send under way started
    navAt: 0,            // last navigation by the user
    submittedAt: 0,      // last send from this page, and its text
    submittedText: '',
    verifyText: null,    // must open the chat the queue has just followed ('': no chat will do)
    checkAt: 0,          // when that was last decided: the newer word wins
    draft: null,         // a draft with files or pills, waiting in the box to be sent
    before: null,        // submittedAt/Text to restore if a send does not go out
    directToken: null
  };

  /* Error and limit notices that predate the current send, or that the user
   * resumed past. Only new ones pause the queue. */
  var seenNotices = new WeakMap();

  function ignoreNotices(nodes) {
    nodes.forEach(function (node) { seenNotices.set(node, D.noticeKey(node)); });
  }

  var handlers = {
    onDebug: function () {}
  };

  /* ------------------------------------------------------------- persistence */

  function setPaused(paused, reason) {
    state.paused = paused;
    state.reason = reason;
    state.pausedAt = Date.now();
  }

  function copy(item) { return Object.assign({}, item); }

  function idsOf(items) {
    var ids = Object.create(null);
    items.forEach(function (item) { ids[item.id] = true; });
    return ids;
  }

  function without(items, ids) {
    return items.filter(function (item) { return !ids[item.id]; });
  }

  function snapshot() {
    return { items: state.items.map(copy), paused: state.paused, reason: state.reason,
      pausedAt: state.pausedAt, orderedAt: state.orderedAt,
      unverified: state.verifyText !== null, checkAt: state.checkAt };
  }

  var unsavedKeys = Object.create(null);
  var adoptedAt = Object.create(null); // newest record seen per queue

  /* Every queue write goes through here, so a failure is never silent. */
  function commit(key, change) {
    function failed() {
      unsavedKeys[key] = true;
      warn(SAVE_WARNING, 'save');
      return false;
    }
    return S.update(key, change).then(function (ok) {
      if (ok === false) return failed();
      // Our own newest write is not news when a stale one lands after it.
      if (typeof ok === 'number' && ok) {
        adoptedAt[key] = Math.max(adoptedAt[key] || 0, ok);
      }
      // Only a real write of this queue shows that it is saved again.
      if (ok !== null) {
        delete unsavedKeys[key];
        if (!Object.keys(unsavedKeys).length) clearWarning('save');
      }
      return true;
    }, failed);
  }

  /* The newer pause decision wins; at a tie, the paused one. */
  function outranks(a, b) {
    return a.pausedAt > b.pausedAt || (a.pausedAt === b.pausedAt && a.paused && !b.paused);
  }

  /* Likewise for "is this the right chat?"; at a tie, "not yet". */
  function doubtOutranks(a, b) {
    return a.checkAt > b.checkAt || (a.checkAt === b.checkAt && a.unverified && !b.unverified);
  }

  /* A doubt over an empty queue is about nothing that could be sent. */
  function speaks(side) { return side.items.length > 0 || !side.unverified; }

  /* Is the stored answer to that question the one to keep? */
  function theirCheck(stored, local) {
    // A newer local doubt wins even over an empty local queue.
    if (local.unverified && (!stored || local.checkAt > stored.checkAt)) return false;
    return !!stored && speaks(stored) && (!speaks(local) || doubtOutranks(stored, local));
  }

  /* A queue another page brought here stays unsent until that page confirms the
   * chat, or the user resumes. */
  function takeCheck(saved) {
    if (!speaks(saved) ||
        !doubtOutranks(saved, { checkAt: state.checkAt, unverified: state.verifyText !== null })) return;
    // Their verification says nothing about local messages their save never
    // saw: the doubt over those stays.
    if (!saved.unverified && state.verifyText !== null) {
      var seen = idsOf(saved.items || []);
      if (state.items.some(function (item) { return !seen[item.id]; })) {
        state.checkAt = Math.max(state.checkAt, saved.checkAt);
        return;
      }
    }
    state.checkAt = saved.checkAt;
    state.verifyText = !saved.unverified ? null : state.verifyText !== null ? state.verifyText : '';
  }

  function settleCheck() {
    state.verifyText = null;
    state.checkAt = Date.now();
  }

  /* Two copies of one message: keep the later edit and the later decision on
   * whether it is in flight. */
  function reconcile(item, other) {
    if ((other.rev || 0) > (item.rev || 0)) {
      item.text = other.text;
      item.rev = other.rev;
      // Baselines counted the old text: they prove nothing about the new one
      // unless a newer mark below brings its own.
      if (!((other.mark || 0) > (item.mark || 0))) {
        delete item.baseline;
        delete item.ownBaseline;
      }
    }
    if ((other.mark || 0) > (item.mark || 0)) {
      item.wasSending = !!other.wasSending || other.status === 'sending' || other.status === 'unconfirmed';
      item.unsure = other.wasSending ? !!other.unsure : other.status === 'unconfirmed';
      if (other.owner !== undefined) item.owner = other.owner;
      if (typeof other.baseline === 'number') item.baseline = other.baseline;
      if (typeof other.ownBaseline === 'number') item.ownBaseline = other.ownBaseline;
      item.mark = other.mark;
    }
  }

  /* `items` arranged as `order` has them, anything new after them, and a
   * message that is on its way first. */
  function inOrder(items, order) {
    var place = Object.create(null);
    order.forEach(function (item, index) { place[item.id] = index; });
    function rank(item) {
      if (item.status !== 'pending') return -1;
      return item.id in place ? place[item.id] : order.length;
    }
    return items.slice().sort(function (a, b) { return rank(a) - rank(b); });
  }

  /* Another tab has this one on its way: only that tab may decide about it. */
  function lockedElsewhere(item) {
    return state.elsewhere && !!item.wasSending && !item.unsure;
  }

  /* Tombstones belong to the queue they were made in. */
  function here() { return state.scope ? state.scope.key : true; }

  /* This tab's queue laid over the stored one, so a save cannot undo what
   * another tab did since: its additions, deletions, edits and pauses stay.
   * Only a recorded removal deletes: absence may just be two saves crossing. */
  function merge(local, stored, key) {
    var removed = Object.create(null);
    // This tab's lifetime tombstones first, stored ones after: the cap in
    // storage keeps the tail, so recent deletions by other tabs must not
    // be pushed out by this tab's old ones.
    Object.keys(state.gone).filter(function (id) { return state.gone[id] === key; })
      .concat(stored ? stored.removed : [])
      .forEach(function (id) { removed[id] = true; });
    var old = stored ? stored.items : [];
    var remote = Object.create(null);
    old.forEach(function (item) { remote[item.id] = item; });
    var items = local.items.filter(function (item) {
      // A send under way is the one thing a removal elsewhere cannot undo.
      if (removed[item.id] && item.status !== 'sending') return false;
      if (remote[item.id]) reconcile(item, remote[item.id]);
      return true;
    });
    var mine = idsOf(local.items);
    old.forEach(function (item) {
      if (!mine[item.id] && !removed[item.id]) items.push(item);
    });
    var theirs = !!stored && outranks(stored, local);
    if (stored && stored.orderedAt > local.orderedAt) items = inOrder(items, stored.items);
    var check = theirCheck(stored, local) ? stored : local;
    // This tab's answer says nothing about messages it never saw: the doubt
    // over them stays, dated so that the answer cannot undo it.
    var unseen = old.some(function (item) { return !mine[item.id] && !removed[item.id]; });
    if (unseen && stored.unverified && !local.unverified) {
      check = { unverified: true, checkAt: Math.max(stored.checkAt, local.checkAt) };
    }
    return {
      items: items,
      orderedAt: Math.max(local.orderedAt, stored ? stored.orderedAt : 0),
      paused: theirs ? stored.paused : local.paused,
      reason: theirs ? stored.reason : local.reason,
      pausedAt: theirs ? stored.pausedAt : local.pausedAt,
      unverified: check.unverified,
      checkAt: check.checkAt,
      removed: Object.keys(removed)
    };
  }

  function persist() {
    // Saving before the stored queue has arrived would overwrite it.
    if (!state.scope || state.loading) return Promise.resolve();
    var local = snapshot();
    var key = state.scope.key;
    return commit(key, function (stored) { return merge(local, stored, key); });
  }

  function wasSending(item) { return !!item.wasSending; }

  /* A send another tab was making when its lease lapsed (frozen/background):
   * if the message is plainly in the chat, it went out — drop it and carry
   * on instead of pausing 'restored'. Only the head, only on text proof. */
  function settleWasSending() {
    // Never before the chat itself is verified, and never while loading.
    if (state.loading || state.verifyText !== null) return false;
    D.invalidate();
    var settled = false;
    var item = head();
    while (item && item.wasSending && item.status === 'pending' && delivered(item)) {
      state.gone[item.id] = here();
      state.items.shift();
      state.sentLog.push({ text: item.text, at: Date.now() });
      settled = true;
      item = head();
    }
    if (settled) persist();
    return settled;
  }

  /* In flight here is not "someone else's send": a returning tab reclaiming
   * its own lease must not pause over its own head item. */
  function foreignWasSending() {
    var me = S.tabId();
    return state.items.some(function (item) {
      return item.wasSending && !(item.owner === me && item.status !== 'pending');
    });
  }

  /* A new-chat address is shared by every tab: the messages of one that is still
   * running stay its own. On a conversation, says whether another tab is at
   * work on it right now. */
  function survey(scope, saved) {
    var me = S.tabId();
    if (!scope.provisional) {
      return S.holder(scope.key).then(function (tab) {
        return { saved: saved, elsewhere: !!tab && tab !== me };
      });
    }
    var owners = (saved ? saved.items : []).map(function (item) { return item.owner; })
      .filter(function (owner, index, all) { return owner && owner !== me && all.indexOf(owner) === index; });
    return Promise.all(owners.map(function (owner) {
      return S.holder(leaseName(scope, owner));
    })).then(function (holders) {
      var live = Object.create(null);
      owners.forEach(function (owner, index) { if (holders[index] === owner) live[owner] = true; });
      if (saved) saved.items = saved.items.filter(function (item) { return !live[item.owner]; });
      return { saved: saved, elsewhere: false };
    });
  }

  /* Merges the stored queue with what is already in memory: messages carried
   * over from a new chat, or queued while this was loading. */
  function loadQueue(scope, from, carried) {
    state.loading = true;
    state.late = null;
    return S.load(scope.key).then(function (saved) {
      return survey(scope, saved);
    }).then(function (found) {
      if (state.scope !== scope) return;
      var saved = found.saved;
      // The loaded record is the newest seen: a stale write landing
      // after it must not resurrect what it no longer holds.
      if (saved && saved.updatedAt) {
        adoptedAt[scope.key] = Math.max(adoptedAt[scope.key] || 0, saved.updatedAt);
      }
      if (saved && !scope.provisional) {
        saved.removed.forEach(function (id) { state.gone[id] = scope.key; });
      }
      state.loading = false;
      state.loadFailed = false;
      clearWarning('load');
      var local = state.items;
      var stored = saved ? saved.items.filter(function (item) { return !state.gone[item.id]; }) : [];
      var draftCame = !!state.draft && !!state.draft.carried;
      // Pre-existing means the destination holds messages this tab never
      // brought or added. Write time cannot tell: another tab may write a
      // pre-existing queue after the switch, and this tab may add to the
      // right new chat before its stored queue arrives.
      var localIds = idsOf(local);
      var preExisting = stored.some(function (item) { return !localIds[item.id]; });
      if (stored.length && preExisting && (carried.length || draftCame)) {
        // It already had a queue, so it is not the new chat: give ours back.
        if (carried.length) {
          // In the order they have now: they may have been moved while loading.
          var back = local.filter(function (item) { return carried.indexOf(item) >= 0; }).map(copy);
          var movedAt = state.orderedAt;
          commit(from.key, function (old) {
            var ids = idsOf(back);
            var combined = back.concat(old ? without(old.items, ids) : []);
            return {
              // Original provisional order, and its chat doubt, survive.
              items: old ? inOrder(combined, old.items) : combined,
              removed: (old ? old.removed : []).filter(function (id) { return !ids[id]; }),
              orderedAt: Math.max(movedAt, old ? old.orderedAt : 0),
              unverified: old ? old.unverified : false,
              checkAt: old ? old.checkAt : 0,
              paused: true, reason: 'manual', pausedAt: Date.now()
            };
          });
          local = local.filter(function (item) { return carried.indexOf(item) < 0; });
          carried = [];
        }
        state.orderedAt = 0; // a reorder made there stays there
        // A Pause pressed since the address changed is the user's own.
        if (!(state.paused && state.pausedAt >= state.switchedRealAt)) {
          state.paused = false;
          state.reason = null;
          state.pausedAt = 0;
        }
        state.awaitTurn = false;
        state.sentAt = 0;
        state.verifyText = null;
        state.checkAt = 0;
        state.addEpoch += 1; // Add text typed for the new chat stays out of this one
        state.addEpochAt = Date.now();
        // It was a chat switch after all. A panel opened or folded since stays so.
        if (state.toggledAt < state.switchedRealAt) state.chipOnly = true;
        // One marked since then is this chat's own.
        if (state.draft && state.draft.carried) state.draft = null;
      }
      // A deletion or edit made in another tab before this load arrived
      // applies to the local copies too, not only to the stored record.
      if (saved) {
        local = local.filter(function (item) {
          return item.status === 'sending' || saved.removed.indexOf(item.id) < 0;
        });
        local.forEach(function (item) {
          var other = stored.filter(function (s) { return s.id === item.id; })[0];
          if (other) reconcile(item, other);
        });
      }
      state.items = without(stored, idsOf(local)).concat(local);
      // Marked while loading: what was stored is older than the draft.
      if (state.draft) stored.forEach(function (item) { state.draft.ahead[item.id] = true; });
      if (stored.length) takeCheck(saved);
      if (saved) state.orderedAt = Math.max(state.orderedAt, saved.orderedAt);
      // Decided while loading, so not saved yet.
      var pressed = state.pausedAt >= state.switchedRealAt;
      // A Pause or Resume pressed while loading is newer than what was stored.
      // On a new-chat address, a pause over nothing of ours is another tab's.
      if (saved && !carried.length && (!scope.provisional || stored.length) && !outranks(state, saved)) {
        state.paused = saved.paused;
        state.reason = saved.reason;
        state.pausedAt = saved.pausedAt;
      }
      // Another tab's new chat shares this address: never send its queue unasked.
      if (scope.provisional && !state.paused &&
          stored.some(function (item) { return item.owner !== S.tabId(); })) {
        setPaused(true, 'manual');
      }
      state.elsewhere = found.elsewhere;
      // A send was in flight when the page went away: never retry blindly. One
      // that another tab is still making is not that.
      if (!found.elsewhere && stored.some(wasSending) && !settleWasSending()) {
        setPaused(true, 'restored');
      }
      // Followed here, then reloaded before the chat was shown to be the right one.
      if (saved && saved.unverified && stored.length) setPaused(true, 'moved');
      var tombstoned = Object.keys(state.gone).some(function (id) {
        return state.gone[id] === scope.key;
      });
      if (local.length || pressed || tombstoned) persist();
      if (state.late) adopt(scope.key, state.late);
      state.late = null;
      render();
      kick();
    }, function () {
      // Unreadable is not empty: stay loading, so nothing is overwritten or sent.
      if (state.scope !== scope) return;
      state.loadFailed = true;
      warn('The stored queue could not be read. Nothing is sent or saved until it can, so ' +
        'messages queued now would be lost by a reload.', 'load');
      setTimeout(function () {
        if (state.scope === scope && state.loading) loadQueue(scope, from, carried);
      }, config.RETRY_MS);
    });
  }

  function restore() {
    if (!state.scope || state.scope.key !== D.scope().key) state.scope = D.scope();
    if (!state.switchedAt) {
      state.switchedAt = Date.now();
      state.switchedRealAt = state.switchedAt;
    }
    return loadQueue(state.scope, null, []);
  }

  /* Brings the stored copy of the queue being left up to date. Everything else
   * was saved when it changed. */
  function leave(previous, carried, pendingSend) {
    var key = previous.key;
    // Followed into a chat that has not been shown to be the right one.
    var unverified = state.verifyText !== null;
    var holdIt = pendingSend || previous.provisional || unverified;
    var why = unverified ? 'moved' : 'manual';
    var local = snapshot();
    if (carried) {
      // Remove only what moves: another tab may share this address.
      if (!carried.length) return;
      commit(key, function (stored) {
        if (!stored) return null;
        stored.items = without(stored.items, idsOf(carried));
        stored.removed = stored.removed.concat(Object.keys(idsOf(carried)));
        return stored;
      });
    } else if (state.loading) {
      // Its stored queue has not arrived: add to it, never replace it.
      if (!local.items.length) return;
      commit(key, function (stored) {
        var check = theirCheck(stored, local) ? stored : local;
        return {
          items: (stored ? without(stored.items, idsOf(local.items)) : []).concat(local.items),
          paused: holdIt || !!(stored && stored.paused),
          reason: (stored && stored.reason) || (holdIt ? why : null),
          pausedAt: Date.now(),
          orderedAt: stored ? stored.orderedAt : 0,
          unverified: check.unverified,
          checkAt: check.checkAt,
          removed: stored ? stored.removed : []
        };
      });
    } else if (holdIt && local.items.length && !local.paused) {
      // Work in flight, or a queue for a chat that does not exist yet, must not
      // resume by itself the next time this address is opened.
      local.paused = true;
      local.reason = why;
      local.pausedAt = Date.now();
      commit(key, function (stored) { return merge(local, stored, key); });
    }
  }

  function switchScope(next) {
    var previous = state.scope;
    if (previous && previous.key === next.key) return;
    var pendingSend = state.items.some(function (item) { return item.status !== 'pending'; });
    // The one case where a queue follows the URL: a brand-new chat that was
    // just sent to receives its conversation id. It takes a recent send and no
    // navigation by the user since: opening another chat looks the same in the URL.
    var promote = !!previous && D.isPromotion(previous, next) && !!state.submittedAt &&
      Date.now() - state.submittedAt < 60000 && state.navAt < state.submittedAt;
    // Leftovers of another tab's new chat stay behind unless resumed here.
    var me = S.tabId();
    var carried = promote ? state.items.filter(function (item) { return item.owner === me; }) : [];
    var stayed = promote && carried.length < state.items.length;

    if (previous) leave(previous, promote ? carried : null, pendingSend);
    dropLease();
    state.scope = next;
    state.items = carried.slice();
    // A waiting draft never goes to another chat.
    if (!promote) state.draft = null;
    else if (state.draft) { state.draft.carried = true; state.draft.emptyAt = 0; }
    // One marked again while sending is still to go: the chat needs checking.
    var toCheck = carried.length || (state.draft && (!state.draft.sending || state.draft.next));
    state.verifyText = toCheck ? state.submittedText : null;
    state.checkAt = toCheck ? Date.now() : 0;
    if (stayed && !carried.length) {
      state.paused = false;
      state.reason = null;
      state.pausedAt = 0;
    }
    state.switchedAt = Date.now();
    state.switchedRealAt = state.switchedAt;
    state.directToken = null; // a late "it was not sent" is about the old page
    state.submittedAt = 0;
    state.before = null;
    state.missingSince = 0;
    state.debug = '';
    state.hold = '';
    state.retryNote = '';
    state.loadFailed = false;
    D.invalidate();
    // A new chat's transcript is a new baseline, not a change in this one.
    state.transcriptSeen = false;
    state.lastTranscriptKey = '';
    if (!promote) {
      state.addEpoch += 1;
      state.addEpochAt = Date.now();
      // The learned send icon stays: clearing it left a window where an
      // unmarked Stop click was read as Send and swallowed. The next direct
      // send in this chat relearns it if it really differs.
      // Another chat starts with the panel folded. A new chat getting its id is not one.
      state.chipOnly = true;
      state.paused = false;
      state.reason = null;
      state.pausedAt = 0;
      state.orderedAt = 0;
      state.awaitTurn = false;
      state.sawReply = false;
      state.direct = false;
      state.sentAt = 0;
      // Let the conversation render before anything is sent into it.
      state.nextSendAt = Date.now() + config.SETTLE_MS;
    } else if (!state.sawReply) {
      // The new-chat page had text of its own: measure the reply from here.
      state.replyBaseline = D.transcriptLength();
    }
    loadQueue(next, previous, carried);
  }

  /* The URL can change between two ticks. */
  function syncScope() {
    if (!state.scope) return;
    var scope = D.scope();
    if (scope.key !== state.scope.key) switchScope(scope);
  }

  /* Another tab saved this conversation's queue. */

  function adopt(key, saved) {
    var scope = state.scope;
    if (!saved || !scope || scope.key !== key) return;
    // A write that timed out can land late, on top of newer state: a
    // record older than the last one adopted here is that stale write,
    // not news, and must not resurrect sent or deleted messages.
    if (saved.updatedAt && adoptedAt[key] && saved.updatedAt < adoptedAt[key]) return;
    if (saved.updatedAt) adoptedAt[key] = Math.max(adoptedAt[key] || 0, saved.updatedAt);
    if (state.loading) {
      state.late = saved;
      return;
    }
    if (scope.provisional) {
      // Another tab's new chat. Only let go of what it has removed or taken over.
      var other = Object.create(null);
      saved.items.forEach(function (item) { other[item.id] = item; });
      var kept = state.items.filter(function (item) {
        if (item.status === 'sending') return true;
        var copyThere = other[item.id];
        if (copyThere && copyThere.owner !== item.owner && copyThere.owner !== S.tabId() &&
            copyThere.mark > (item.mark || 0)) return false;
        return saved.removed.indexOf(item.id) < 0;
      });
      if (kept.length !== state.items.length) {
        state.items = kept;
        render();
      }
      // Leftovers of a tab that has since closed or promoted become visible
      // here too, not only after a reload. Live owners stay filtered out.
      var known = idsOf(state.items);
      var fresh = saved.items.filter(function (item) {
        return !known[item.id] && !state.gone[item.id] &&
          saved.removed.indexOf(item.id) < 0 && item.owner !== S.tabId();
      });
      if (fresh.length) {
        survey(scope, { items: fresh.slice() }).then(function (found) {
          if (state.scope !== scope || state.loading) return;
          var still = idsOf(state.items);
          var add = found.saved.items.filter(function (item) {
            return !still[item.id] && !state.gone[item.id];
          });
          if (!add.length) return;
          state.items = state.items.concat(add);
          // Older leftovers go ahead of a waiting draft, not behind it.
          if (state.draft) add.forEach(function (item) { state.draft.ahead[item.id] = true; });
          if (!state.paused) setPaused(true, 'manual');
          render();
        }).catch(function () { /* Another save or tick surveys again. */ });
      }
      return;
    }
    saved.removed.forEach(function (id) { state.gone[id] = key; });
    takeCheck(saved);
    var mine = Object.create(null);
    state.items.forEach(function (item) { mine[item.id] = item; });
    var theirs = Object.create(null);
    saved.items.forEach(function (item) { theirs[item.id] = item; });
    var own = inFlight() ? head() : null;
    // Deleted or resumed elsewhere: an unconfirmed send is let go.
    if (own && own.status === 'unconfirmed' &&
        (state.gone[own.id] || (theirs[own.id] && theirs[own.id].mark > (own.mark || 0)))) own = null;
    var behind = state.checkAt > saved.checkAt; // that save lacks something decided here
    var items = [];
    saved.items.forEach(function (item) {
      if (state.gone[item.id]) {
        if (saved.removed.indexOf(item.id) < 0) behind = true;
        return;
      }
      if (own && item.id === own.id) {
        if (!item.wasSending) behind = true; // the in-flight marker was lost
        return;
      }
      var local = mine[item.id];
      if (local) {
        if ((local.rev || 0) > item.rev || (local.mark || 0) > item.mark) behind = true;
        reconcile(item, local);
        item.tries = local.tries;
      }
      items.push(item);
    });
    // Added here and not in that save: keep.
    var unsaved = state.items.filter(function (item) {
      return item !== own && !theirs[item.id] && !state.gone[item.id];
    });
    items = items.concat(unsaved);
    // A newer reorder made here places the unsaved ones too.
    if (state.orderedAt > saved.orderedAt) {
      items = inOrder(items, state.items);
      behind = true;
    } else {
      state.orderedAt = saved.orderedAt;
    }
    if (own) items.unshift(own);
    state.items = items;
    // Another page shows a message on its way, so a lease held here may have
    // lapsed: locked, and nothing sent, until a claim says who is sending.
    if (items.some(function (item) { return item.wasSending && !item.unsure; })) {
      state.elsewhere = true;
      state.leaseScope = null;
      state.leaseAt = 0;
    }
    if (outranks(saved, state)) {
      state.paused = saved.paused;
      state.reason = saved.reason;
      state.pausedAt = saved.pausedAt;
    } else if (outranks(state, saved)) {
      behind = true;
    }
    // Two tabs can write over each other: put back what was lost.
    if (behind || unsaved.length) persist();
    render();
    kick();
  }

  /* --------------------------------------------------------------- queue ops */

  function add(text, fromBox) {
    var value = String(text == null ? '' : text).replace(/\s+$/, '');
    if (!value.trim()) return null;
    syncScope();
    var wasEmpty = !pending();
    var item = { id: U.id(), text: value, status: 'pending', owner: S.tabId() };
    // The waiting draft lost its files and pills and was queued as text: same place.
    if (fromBox && state.draft && !state.draft.sending) {
      state.items.splice(draftIndex(), 0, item);
      state.draft = null;
      state.orderedAt = Date.now();
    } else {
      state.items.push(item);
    }
    // A short beat before the first send, so the queue is visible for a moment.
    clearWarning('other');
    if (wasEmpty) {
      state.nextSendAt = Date.now() + config.QUEUE_BEAT_MS;
      // Typed into the chat on screen: nothing carried over is left to check.
      if (!state.loading && state.verifyText !== null) settleCheck();
    }
    // An old automatic pause must not swallow new messages. A manual one stays.
    // While loading, local emptiness says nothing about the stored pause.
    if (wasEmpty && !state.loading && state.reason && state.reason !== 'manual') setPaused(false, null);
    persist();
    render();
    kick();
    return item;
  }

  function remove(id) {
    if (state.draft && id === state.draft.id) {
      // Paused mid-send the draft must still be removable: the watch
      // self-terminates when the draft goes, and isBusy covers a press
      // that had in fact landed.
      if (!state.draft.sending || state.paused) {
        if (state.draft.sending) state.busy = false; // its watch is over
        dropDraft();
      }
      return;
    }
    var index = indexOf(id);
    if (index < 0) return;
    if (state.items[index].status === 'sending' || lockedElsewhere(state.items[index])) return;
    state.gone[id] = here();
    state.items.splice(index, 1);
    if (!pending() && !state.loading) {
      if (state.paused || state.reason) setPaused(false, null);
      // Nothing carried over is left to check, and other tabs must hear that.
      if (!state.loading && state.verifyText !== null) settleCheck();
      state.debug = '';
    }
    persist();
    render();
  }

  function editItem(id, text) {
    var index = indexOf(id);
    if (index < 0 || state.items[index].status === 'sending' || lockedElsewhere(state.items[index])) return;
    var value = String(text == null ? '' : text).replace(/\s+$/, '');
    if (!value.trim()) {
      remove(id);
      return;
    }
    state.items[index].text = value;
    state.items[index].rev = Date.now();
    delete state.items[index].baseline;
    delete state.items[index].ownBaseline;
    persist();
    render();
  }

  function move(id, delta) {
    if (state.loading) return; // stored items would undo it on arrival
    if (state.draft && moveDraft(id, delta)) return;
    var index = indexOf(id);
    if (index < 0) return;
    var target = index + delta;
    if (target < 0 || target >= state.items.length) return;
    // Nothing may be moved above a message that is on its way.
    if (state.items[index].status !== 'pending' || state.items[target].status !== 'pending') return;
    if (lockedElsewhere(state.items[index]) || lockedElsewhere(state.items[target])) return;
    state.orderedAt = Date.now();
    var item = state.items.splice(index, 1)[0];
    state.items.splice(target, 0, item);
    persist();
    render();
  }

  function indexOf(id) {
    for (var i = 0; i < state.items.length; i += 1) {
      if (state.items[i].id === id) return i;
    }
    return -1;
  }

  function pause(code) {
    if (state.paused && state.reason === code) return;
    setPaused(true, code);
    if (DEBUGGABLE[code]) state.debug = buildDebug(code);
    persist();
    render();
  }

  function resume() {
    // A reply that is over, or never came, must not be waited for again.
    if (state.awaitTurn && (state.reason === 'error' || state.reason === 'stopped' ||
        (!state.sawReply && Date.now() - state.sentAt >= config.REPLY_WAIT_MS))) {
      state.awaitTurn = false;
      state.direct = false;
    }
    // The user has seen whatever notices are on the page now.
    ignoreNotices(D.errorMarks().concat(D.limitMarks()));
    setPaused(false, null);
    // Paused time was not observable: a head still confirming gets its
    // window from now, not an instant 'unconfirmed' on Resume.
    if (head() && head().status === 'sending') head().sentAt = Date.now();
    // Pressed while loading, it cannot have seen that the chat is in doubt.
    if (!state.loading && state.verifyText !== null) settleCheck();
    if (state.draft) state.draft.editedAt = 0;
    state.debug = '';
    state.nextSendAt = 0;
    state.items.forEach(function (item) {
      if (lockedElsewhere(item)) return;
      if (item.status === 'unconfirmed') item.status = 'pending';
      delete item.wasSending;
      item.mark = Date.now();
      item.owner = S.tabId(); // seen and released here
      item.tries = 0;
    });
    persist();
    render();
    kick();
  }

  /* ----------------------------------------------------------- waiting draft */

  /* Files and pills have no plain-text form, so such a draft is never copied or
   * cleared: it waits in the box, takes a place in line, and is sent from there.
   * It lives only in this page, like the box itself. */

  function pending() { return state.items.length + (state.draft ? 1 : 0); }

  function newDraft() {
    return { id: U.id(), ahead: idsOf(state.items), text: '', seen: null, box: '',
      files: '', editedAt: 0, emptyAt: 0, sending: false, next: false };
  }

  /* How many queued messages are still ahead of the draft. */
  function draftIndex() {
    var at = 0;
    state.items.forEach(function (item, index) { if (state.draft.ahead[item.id]) at = index + 1; });
    return at;
  }

  function boxHolds(editor) {
    return !!D.readBest(editor).trim() || D.hasAtoms(editor) || D.hasAttachments(editor);
  }

  function holdDraft() {
    syncScope();
    if (state.draft) {
      // Marked again while sending: note what was queued by then, for its place.
      state.draft.next = state.draft.sending && (state.draft.next || idsOf(state.items));
    } else {
      if (!state.items.length && !state.loading) {
        if (state.reason && state.reason !== 'manual') setPaused(false, null);
        if (!state.loading && state.verifyText !== null) settleCheck();
        persist();
      }
      state.draft = newDraft();
    }
    refreshDraft();
    // Enter says it is finished: no need to wait for the edit to settle.
    if (state.draft) state.draft.editedAt = 0;
    render();
    kick();
  }

  function dropDraft() {
    state.draft = null;
    if (!state.items.length && !state.loading) {
      // Nothing is left to hold or to check, and other tabs must hear that.
      var doubted = !state.loading && state.verifyText !== null;
      var held = state.paused;
      if (doubted) settleCheck();
      if (held) {
        setPaused(false, null);
        state.debug = '';
      }
      if (doubted || held) persist();
    }
    render();
  }

  /* Follows what the user does with the box while the draft waits. */
  function refreshDraft() {
    var draft = state.draft;
    var editor = draft && !draft.sending && D.composer();
    if (!editor) return;
    if (!boxHolds(editor)) {
      draft.emptyAt = draft.emptyAt || Date.now();
      // A page that is re-rendering shows an empty box for a moment.
      if (Date.now() - draft.emptyAt > config.MISSING_GRACE_MS) dropDraft();
      return;
    }
    var text = D.readBest(editor).trim();
    var seen = text + '|' + D.attachmentKey(editor);
    if (draft.seen !== null && draft.seen !== seen) draft.editedAt = Date.now();
    draft.seen = seen;
    draft.emptyAt = 0;
    draft.text = text || 'Attached files';
  }

  /* The user's own key or cut emptied the box: called off at once. */
  function checkDraft() {
    var editor = state.draft && !state.draft.sending && D.composer();
    if (editor && !boxHolds(editor)) dropDraft();
  }

  /* A step across the draft moves the draft, not the message. */
  function moveDraft(id, delta) {
    var at = draftIndex();
    var index = indexOf(id);
    var to;
    if (id === state.draft.id) to = at + delta;
    else if ((index === at && delta < 0) || (index === at - 1 && delta > 0)) to = at - delta;
    else return false;
    // A message another tab is sending may not cross the draft either.
    if (index >= 0 && id !== state.draft.id && lockedElsewhere(state.items[index])) return true;
    var locked = to < at && !!state.items[to] && lockedElsewhere(state.items[to]);
    if (!state.draft.sending && !locked && to >= (inFlight() ? 1 : 0) && to <= state.items.length) {
      state.draft.ahead = idsOf(state.items.slice(0, to));
      render();
      kick();
    }
    return true;
  }

  /* Presses Send on the draft as it stands: Enter, then at most one click. */
  function sendDraft() {
    var draft = state.draft;
    var editor = D.composer();
    if (!editor) {
      state.hold = 'message box not found';
      noteMissing();
      return;
    }
    state.missingSince = 0;
    if (D.foreignFocus(editor)) { state.hold = 'another text field has focus'; return; }
    if (D.blockingDialog()) { state.hold = 'a dialog is open'; return; }
    if (!boxHolds(editor)) return;
    if (Date.now() - draft.editedAt < config.SETTLE_MS) { state.hold = 'for your edit to settle'; return; }
    // No usable Send yet (a file still uploading), or it shows something else.
    if (!D.sendButton(editor) || showsStop(editor)) { state.hold = 'for the send button'; return; }
    var before = { turns: D.userTurns().length, answers: D.answerCount(),
      at: state.submittedAt, text: state.submittedText, replying: false };
    ignoreNotices(D.errorMarks());
    state.busy = true;
    draft.sending = true;
    draft.doubted = false;
    draft.next = false; // a mark made during an earlier attempt is spent
    draft.box = D.readBest(editor);
    draft.files = D.attachmentKey(editor);
    state.submittedAt = Date.now();
    state.submittedText = D.plainDraft(editor);
    // Marked Send first, as in attemptSend; Enter is the fallback in watchDraft.
    var marked = D.sendButton(editor);
    var clicked = !!(marked && D.isMarkedSend(marked) && !showsStop(editor));
    D.internal(function () {
      if (clicked) marked.click();
      else D.pressEnter(editor);
    });
    watchDraft(draft, before, Date.now(), clicked, !clicked, Date.now());
  }

  function watchDraft(draft, before, start, clicked, entered, lastCheck) {
    setTimeout(function () {
      // Frozen/background while watching: the confirm window must not expire
      // while nobody was watching, same rule as tick().
      var checkNow = Date.now();
      var elapsed = lastCheck ? checkNow - lastCheck : 0;
      if (elapsed > 10000) start += elapsed - 200;
      lastCheck = checkNow;
      syncScope();
      D.invalidate();
      if (state.draft !== draft) { state.busy = false; return; } // the chat changed
      // Paused time is not observable either: the confirm window shifts
      // with it, so Resume does not inherit an almost-expired deadline
      // and a manual pause is not overwritten by 'unconfirmed'.
      if (state.paused && elapsed > 0 && elapsed <= 10000) start += elapsed;
      var editor = D.composer();
      // A reply on the move may be an earlier one resuming: by itself it does not
      // show that the draft went, it only rules out pressing again.
      before.replying = before.replying || D.generating().active || D.answerCount() > before.answers;
      var textTaken = !!editor && !!draft.box.trim() && !D.readBest(editor).trim();
      if ((editor && !boxHolds(editor)) || D.userTurns().length > before.turns ||
          (before.replying && textTaken)) {
        finishDraft(draft, before);
        return;
      }
      var waited = Date.now() - start;
      var changed = !!editor && D.readBest(editor) !== draft.box;
      // Paused or edited mid-watch: doubted. Resume must not re-arm the
      // fallback press on a draft that may already have been accepted.
      if (changed || state.paused) draft.doubted = true;
      // Pausing, or typing the next message, does not end confirmation:
      // abandoning the watch erased the doubt and Resume re-pressed Send.
      if (waited < config.SEND_CONFIRM_MS) {
        var ready = !changed && !state.paused && !draft.doubted && !before.replying && editor &&
          !state.passive && state.scope && state.leaseScope === leaseName(state.scope) &&
          Date.now() <= state.leaseExpiresAt - 1000 &&
          waited >= config.ENTER_WAIT_MS && D.attachmentKey(editor) === draft.files;
        var button = ready && !clicked && D.sendButton(editor);
        if (button && !showsStop(editor)) {
          D.internal(function () { button.click(); });
          clicked = true;
        } else if (ready && clicked && !entered) {
          // Click did not take: synthetic Enter is the remaining route.
          D.internal(function () { D.pressEnter(editor); });
          entered = true;
        }
        watchDraft(draft, before, start, clicked, entered, lastCheck);
        return;
      }
      // Not sent as far as can be told: never press again unasked.
      state.busy = false;
      draft.sending = false;
      var unsure = changed || before.replying;
      if (!unsure) {
        state.submittedAt = before.at;
        state.submittedText = before.text;
      }
      // Even over a manual pause: the doubt must survive to Resume.
      pause(unsure ? 'unconfirmed' : 'send-button');
    }, 200);
  }

  function finishDraft(draft, before) {
    var editor = D.composer();
    state.busy = false;
    // Marked again while sending: only something new in the box can be meant,
    // never what was just sent and has not been cleared away.
    var text = draft.next && editor ? D.readBest(editor) : '';
    var again = draft.next && !!editor && boxHolds(editor) &&
      ((!!text.trim() && text !== draft.box) || D.attachmentKey(editor) !== draft.files);
    state.draft = again ? newDraft() : null;
    // It goes ahead of anything queued after it was marked.
    if (again) state.draft.ahead = draft.next;
    refreshDraft();
    state.sentLog.push({ text: draft.text, at: Date.now() });
    state.direct = false;
    state.awaitTurn = true;
    state.sawReply = D.answerCount() > before.answers;
    state.answersAtSend = D.answerCount();
    state.replyBaseline = D.transcriptLength();
    state.sentAt = Date.now();
    state.lastSendAt = state.sentAt;
    state.lastChangeAt = state.sentAt;
    render();
  }

  /* ---------------------------------------------------------------- sending */

  /* Is ChatGPT answering right now? The stop control when it exists, and
   * otherwise the transcript still moving: the signed-in page has no stop
   * marker to look for. */
  function isBusy() {
    var generation = D.generating();
    if (generation && generation.active) return true;
    return Date.now() - Math.max(state.lastChangeAt || 0, state.wakeAt || 0) < config.BUSY_WINDOW_MS;
  }

  /* The composer button no longer looks like the one that sent the user's last
   * message: it is showing Stop (or something else that must not be pressed). */
  function showsStop(editor) {
    var button = editor && D.sendButton(editor);
    // A marked Send (sendButton already excluded Stop controls) is not
    // vetoed by an icon change: that wedged the queue on a re-rendered icon.
    if (!button || D.isMarkedSend(button)) return false;
    return !!(state.sendIcon && D.iconOf(button) !== state.sendIcon);
  }

  /* Should Enter go into the queue? Only if sending it now would be wrong:
   * a reply is running, or older messages are still ahead of it. Otherwise the
   * real keypress goes to ChatGPT, which is the one send path that cannot fail. */
  function shouldQueue(editor) {
    syncScope();
    D.invalidate();
    if (isBusy() || showsStop(editor)) return true;
    // A waiting draft must not be sent by hand past an unverified chat,
    // another tab's lease, or a stored queue still on its way.
    if (state.draft && (state.verifyText !== null || state.passive || state.loading ||
        !state.scope || state.leaseScope !== leaseName(state.scope) ||
        // Expiry alone is claim latency, and while paused hand-sending
        // the draft is the user's documented escape: only an unpaused
        // queue is held by a stale lease here.
        (!state.paused && Date.now() > state.leaseExpiresAt - 1000) ||
        (state.lastTickAt && Date.now() - state.lastTickAt > 10000))) return true;
    if (state.paused) return false;
    // The stored queue is still on its way and may hold older messages. Not
    // when it cannot be read: nothing queued then would be sent.
    if (state.scope && state.loading && !state.loadFailed) return true;
    return state.items.length > 0 || state.awaitTurn || state.busy;
  }

  /* The user's own keypress is going to ChatGPT: wait for that reply before
   * sending anything queued after it. Returns what is needed to undo this. */
  function noteDirectSend(text) {
    syncScope();
    D.invalidate();
    ignoreNotices(D.errorMarks());
    // Pressed again on the same message before the first press was judged: the
    // way back is still to how things stood before the first. A marked draft whose
    // files or pills are still in the box is that same message, edited or not.
    var earlier = state.directToken;
    var box = earlier && earlier.draft && D.composer();
    var from = earlier && (U.normalize(state.submittedText) === U.normalize(text) ||
      (box && (D.hasAttachments(box) || D.hasAtoms(box)))) ? earlier : state;
    var token = {};
    ['awaitTurn', 'direct', 'sawReply', 'sentAt', 'lastSendAt', 'lastChangeAt', 'replyBaseline', 'answersAtSend',
      'submittedAt', 'submittedText']
      .forEach(function (name) { token[name] = from[name]; });
    token.draft = state.draft || from.draft;
    // Sent by hand: it must not be sent again.
    if (state.draft && !state.draft.sending) state.draft = null;
    state.awaitTurn = true;
    state.direct = true;
    state.sawReply = false;
    state.sentAt = Date.now();
    state.lastSendAt = state.sentAt;
    state.lastChangeAt = state.sentAt;
    state.submittedAt = state.sentAt;
    state.submittedText = text;
    state.answersAtSend = D.answerCount();
    state.replyBaseline = D.transcriptLength() + U.flatten(text).length;
    state.directToken = token;
    return token;
  }

  /* Did the page really send it? Only then is the button's icon known to be Send. */
  function settleDirectSend(token, sent, icon) {
    // A stale token (chat switched, later press) must not learn its icon
    // into the chat now on screen.
    if (state.directToken !== token) return; // a later press is judged instead
    if (sent && icon) state.sendIcon = icon;
    state.directToken = null;
    if (sent || !state.direct) return;
    var marked = state.draft;
    Object.keys(token).forEach(function (name) { state[name] = token[name]; });
    // A draft marked since that press is still waiting in the box, in the
    // place it was marked: it wins over the token's older draft object.
    if (marked && marked !== token.draft) state.draft = marked;
    else state.draft = state.draft || marked;
  }

  function head() {
    return state.items.length ? state.items[0] : null;
  }

  function inFlight() {
    var item = head();
    return !!item && item.status !== 'pending';
  }

  function pruneSentLog() {
    var cutoff = Date.now() - config.SENT_LINGER_MS;
    state.sentLog = state.sentLog.filter(function (entry) { return entry.at > cutoff; }).slice(-4);
  }

  function delivered(item) {
    // No baseline (a record from before they were persisted) proves nothing:
    // an identical older message must not drop an unsent head.
    if (typeof item.baseline !== 'number' && typeof item.ownBaseline !== 'number') return false;
    var own = D.countInUserTurns(item.text);
    if (own >= 0 && typeof item.ownBaseline === 'number' && item.ownBaseline >= 0) {
      return own > item.ownBaseline;
    }
    return typeof item.baseline === 'number' && D.countInTranscript(item.text) > item.baseline;
  }

  /* More in the chat than the message itself: the answer is already there. */
  function replyArrived(item) {
    return D.answerCount() > item.answersBefore ||
      D.transcriptLength() > item.lengthBefore + U.flatten(item.text).length + REPLY_MARGIN;
  }

  function confirmIfDelivered() {
    var item = head();
    if (!item || !delivered(item)) return false;
    // Right after submitting, extra text is page chrome, not yet the answer.
    // A new answer turn is proof at any age; extra length only later on.
    accept(item, D.answerCount() > item.answersBefore ||
      (Date.now() - item.submitAt > config.LATE_CONFIRM_MS && replyArrived(item)));
    return true;
  }

  /* Is this the chat that message started? A new chat opens with it; one that
   * only mentions it, or already has a history, is some other chat. */
  function startedWith(text) {
    // Letters and digits only: markup may render differently.
    function plain(value) {
      return value.replace(/[^\p{L}\p{M}\p{N}]+/gu, '') || value.replace(/\s+/g, '');
    }
    var sent = plain(text);
    var turns = D.userTurnTexts();
    // Files or pills alone leave nothing to recognise.
    if (!sent || turns.length > 2) return false;
    // A short message turns up inside other text ("hi" in "this"), so it must
    // be the whole first message, or a whole piece of the opening.
    if (sent.length < 20) {
      if (turns.length && plain(turns[0]) === sent) return true;
      var seen = 0;
      return D.openingParts().some(function (part) {
        var piece = plain(part);
        var early = seen < 200;
        seen += piece.length;
        return early && piece === sent;
      });
    }
    var found = plain(turns.length ? turns[0] : D.transcriptText()).indexOf(sent.slice(0, 40));
    // Near the start: a later quote of the message is not the chat it opened.
    return found >= 0 && found < 200;
  }

  /* The chat on screen is the one the queue followed: storage must know it too. */
  function verified() {
    settleCheck();
    persist();
  }

  function accept(item, replied) {
    state.gone[item.id] = here();
    state.items.shift();
    state.direct = false;
    state.sentLog.push({ text: item.text, at: Date.now() });
    state.userTurns = D.userTurns().length;
    state.awaitTurn = true;
    // Confirmed late, the reply can already be there: do not wait for it to start.
    state.sawReply = replied;
    state.answersAtSend = D.answerCount();
    state.replyBaseline = D.transcriptLength();
    state.sentAt = Date.now();
    state.lastSendAt = state.sentAt;
    state.lastChangeAt = state.sentAt;
    persist();
    render();
  }

  function attemptSend(item) {
    var editor = D.composer();
    if (!editor) {
      state.hold = 'message box not found';
      noteMissing();
      return;
    }
    state.missingSince = 0;
    if (D.foreignFocus(editor)) { state.hold = 'another text field has focus'; return; }
    if (D.hasAttachments(editor)) { state.hold = 'a file is attached'; return; }
    if (D.blockingDialog()) { state.hold = 'a dialog is open'; return; }

    // If the box still holds exactly the message we are about to send, it is a
    // stale injection from a send that never cleared: drop it first so it cannot
    // wedge the queue on the "has a draft" gate forever.
    if (D.hasDraft(editor) && !D.hasAtoms(editor) &&
        U.normalize(D.readBest(editor)) === U.normalize(item.text)) {
      D.forceClear(editor);
    } else if (D.hasDraft(editor)) {
      // A real user draft: never touch it, wait for it to go away.
      state.hold = 'text is in the message box';
      return;
    }

    var baseline = D.countInTranscript(item.text);
    ignoreNotices(D.errorMarks());
    item.lengthBefore = D.transcriptLength();
    item.ownBaseline = D.countInUserTurns(item.text); // -1: turns unmarked, unknown
    item.answersBefore = D.answerCount();
    item.turnsBefore = D.userTurns().length;
    item.taken = false;
    var readback = D.writeComposer(editor, item.text);
    if (U.normalize(readback) !== U.normalize(item.text)) {
      D.forceClear(editor);
      pause('write-failed');
      return;
    }
    state.busy = true;
    // Locked while it is being sent: no delete, edit or reorder.
    item.status = 'sending';
    item.baseline = baseline;
    item.sentAt = Date.now();
    item.submitAt = item.sentAt;
    item.mark = item.sentAt;
    state.before = { armed: item.sentAt, at: state.submittedAt, text: state.submittedText };
    state.submittedAt = item.sentAt;
    state.submittedText = item.text;
    state.sendScope = state.scope;
    item.enterTried = false;
    item.clicked = false;
    item.submitted = false;
    item.lastPressAt = 0;
    var marked = D.sendButton(editor);
    var first = marked && D.isMarkedSend(marked) && !showsStop(editor) ? 'click' : 'enter';
    var deadline = item.submitAt + config.ENTER_WAIT_MS * 3 + config.SEND_BUTTON_WAIT_MS;
    // The in-flight marker must be stored before anything is pressed: a
    // crash or lease expiry after an unrecorded send would resend it.
    persist().then(function (ok) {
      if (state.items.indexOf(item) < 0) { state.busy = false; return; }
      if (ok === false) {
        // Take our text back: left in the box it could be queued or sent
        // by hand, and then sent again when the retry goes out.
        var box = D.composer();
        if (box && U.normalize(D.readComposer(box)) === U.normalize(item.text)) D.forceClear(box);
        unlock(item);
        state.nextSendAt = Date.now() + config.RETRY_MS;
        render();
        return;
      }
      deliver(item, editor, deadline, first);
    });
  }

  /* Submitted: now wait for it to show up in the chat. `taken` says the page
   * emptied the box, which counts as evidence if the text renders differently. */
  function finishSend(item, taken) {
    item.taken = taken;
    state.direct = false;
    state.retryNote = '';
    item.status = 'sending';
    item.sentAt = Date.now();
    state.awaitTurn = false;
    state.sawReply = false;
    state.replyBaseline = D.transcriptLength();
    state.lastChangeAt = Date.now();
    state.busy = false;
    persist();
    render();
  }

  /* Not sent: the message is an ordinary queued one again. */
  function unlock(item) {
    state.busy = false;
    item.status = 'pending';
    item.mark = Date.now();
    // Nothing was sent, so this attempt cannot have started a chat.
    if (state.before && state.submittedAt === state.before.armed) {
      state.submittedAt = state.before.at;
      state.submittedText = state.before.text;
    }
    state.before = null;
    persist();
    render();
  }

  function deliver(item, editor, deadline, step) {
    try {
      advance(item, editor, deadline, step);
    } catch (error) {
      // Unknown whether it went out: hold it, neither wedge nor resend.
      console.error('[chatgpt-queue] send failed', error);
      state.busy = false;
      if (state.items.indexOf(item) < 0) return;
      item.status = 'unconfirmed';
      item.mark = Date.now();
      pause('unconfirmed');
    }
  }

  /* Sending, in three steps. The signed-in page has no submit button at all, so
   * pressing Enter is the primary path; the send control and requestSubmit are
   * only fallbacks, and every step re-reads the composer to see if it worked. */
  function advance(item, editor, deadline, step) {
    function next(name, wait) {
      setTimeout(function () { deliver(item, editor, deadline, name); }, wait);
    }
    syncScope();
    // Left this conversation: its stored queue has the item as in flight.
    if (state.items.indexOf(item) < 0) {
      state.busy = false;
      return;
    }
    D.invalidate();
    var current = D.composer();
    var value = current ? U.normalize(D.readComposer(current)) : '';
    var holds = !!current && value === U.normalize(item.text);

    // The address changed under the send: nothing on the screen that follows is
    // pressed or cleared, as matching text there may be the user's own draft.
    // The chat itself has to show the message.
    if (state.scope !== state.sendScope) {
      if (!item.lastPressAt) {
        // Never pressed (the persist wait outlasted a promotion): ordinary
        // queued message again, not 45s of manufactured doubt. On promotion
        // the box is the same page's, so our text comes back out of it.
        if (holds && state.sendScope && state.sendScope.provisional) D.forceClear(current);
        unlock(item);
        return;
      }
      finishSend(item, !!current && !value);
      return;
    }

    if (step !== 'enter' || item.lastPressAt) {
      // In the chat already, even if the box never cleared: do not press again.
      if (delivered(item)) {
        if (holds) D.forceClear(current);
        finishSend(item, true);
        return;
      }
      // The box no longer holds the message. Empty: the page took it. Anything
      // else may be the user typing, so only the chat can prove delivery.
      // Before any press, though, nothing was submitted: the box was cleared
      // or edited during the pre-send save, so it is an ordinary queued
      // message again, not manufactured doubt.
      if (!holds) {
        if (!item.lastPressAt) unlock(item);
        else finishSend(item, !!current && !value);
        return;
      }
      // The chat grew by about a message: probably sent and rendered
      // differently. Never press again; only confirmation may drop it.
      var size = U.flatten(item.text).length;
      if (item.lastPressAt &&
          D.transcriptLength() - item.lengthBefore >= Math.max(8, Math.floor(size * 0.8))) {
        D.forceClear(current);
        finishSend(item, false);
        return;
      }
    }
    // Lease lost or unconfirmed since the ladder started (freeze, another
    // tab took over): never press again. Confirmation only, or unlock if
    // nothing was ever pressed.
    if (state.passive || state.leaseScope !== leaseName(state.scope) ||
        Date.now() > state.leaseExpiresAt - 1000) {
      if (!item.lastPressAt) {
        if (holds) D.forceClear(current);
        unlock(item);
      } else finishSend(item, false);
      return;
    }
    if (state.paused && holds && item.lastPressAt) {
      // Paused after a press: confirmation, not unlock-and-resend on Resume.
      finishSend(item, false);
      return;
    }
    if (state.paused || !holds || current !== editor) {
      // Take our text back so it cannot also be sent by hand.
      if (holds) D.forceClear(current);
      unlock(item);
      return;
    }
    // Any two presses are spaced by ENTER_WAIT: a slow page that accepted
    // the first press but has not cleared the box must not be pressed again.
    var sincePress = item.lastPressAt ? Date.now() - item.lastPressAt : Infinity;
    // Never pressed is not a freeze: restarting spacing there delayed every
    // first press and falsely marked the message as already pressed.
    if (item.lastPressAt && (sincePress < 0 || sincePress > 10000)) {
      // Frozen or clock moved: spacing restarts, so the overdue timer does
      // not press at once on wake before tick and the lease claim run.
      item.lastPressAt = Date.now();
      next(step, config.ENTER_WAIT_MS);
      return;
    }
    if (sincePress < config.ENTER_WAIT_MS) {
      next(step, config.ENTER_WAIT_MS - sincePress);
      return;
    }

    if (step === 'enter') {
      item.enterTried = true;
      item.lastPressAt = Date.now();
      D.internal(function () { D.pressEnter(editor); });
      next('click', 350);
      return;
    }

    if (step === 'click') {
      // A reply that began after our press is most likely the answer to it.
      // Before any press it is someone else's: unlock and retry later.
      if (D.generating().active) {
        D.forceClear(current);
        if (item.lastPressAt) finishSend(item, false);
        else {
          state.nextSendAt = Date.now() + config.RETRY_MS;
          state.retryNote = 'ChatGPT is still answering';
          unlock(item);
        }
        return;
      }
      if (item.clicked) { advance(item, editor, deadline, 'submit'); return; }
      var button = D.sendButton(current);
      if (showsStop(current)) {
        // Still answering: take the text back and try later. Counted, so a
        // permanently changed icon pauses instead of retrying forever.
        D.forceClear(current);
        item.tries = (item.tries || 0) + 1;
        unlock(item);
        if (item.tries >= config.MAX_TRIES) pause('send-button');
        else {
          state.nextSendAt = Date.now() + config.RETRY_MS;
          state.retryNote = 'ChatGPT is still answering';
          render();
        }
        return;
      }
      if (button) {
        item.clicked = true;
        item.lastPressAt = Date.now();
        D.internal(function () { button.click(); });
        next('submit', 350);
      } else if (!item.enterTried) {
        advance(item, editor, deadline, 'enter');
      } else if (Date.now() < deadline) {
        next('click', 100);
      } else {
        advance(item, editor, deadline, 'submit');
      }
      return;
    }

    if (step === 'submit') {
      var form = current.closest(X.form);
      if (form && !item.submitted && typeof form.requestSubmit === 'function') {
        item.submitted = true;
        item.lastPressAt = Date.now();
        D.internal(function () { form.requestSubmit(); });
      }
      next('verify', 350);
      return;
    }

    // Click did not take and Enter was never tried: try it before giving up.
    if (!item.enterTried) {
      advance(item, editor, deadline, 'enter');
      return;
    }
    // Refused: take our text back out, keep the message, try again later.
    D.forceClear(current);
    notSent(item);
  }

  function notSent(item) {
    item.tries = (item.tries || 0) + 1;
    unlock(item);
    if (item.tries >= config.MAX_TRIES) {
      pause('send-button');
      return;
    }
    state.nextSendAt = Date.now() + config.RETRY_MS * item.tries;
    state.retryNote = 'ChatGPT refused it, retrying';
    render();
  }

  function noteMissing() {
    // A page that is still rendering is not a broken selector: wait for the
    // app shell to settle before complaining.
    if (document.readyState !== 'complete') {
      state.missingSince = 0;
      return;
    }
    var now = Date.now();
    if (!state.missingSince) state.missingSince = now;
    if (now - state.missingSince > config.MISSING_GRACE_MS) pause('missing-composer');
  }

  /* A reply is finished when nothing has changed for SETTLE_MS and ChatGPT is
   * not streaming. Until the reply starts we wait a grace period instead. */
  function turnFinished(generation) {
    var now = Date.now();
    if (generation.active) return false;
    if (now - state.sentAt < config.MIN_TURN_MS) return false;
    if (state.sawReply && now - state.lastChangeAt >= config.SETTLE_MS) return true;
    if (!state.sawReply && now - state.sentAt < config.REPLY_WAIT_MS) return false;
    if (!state.sawReply) {
      // Nothing to protect: stop waiting instead of pausing.
      if (state.direct || !pending()) return true;
      // The transcript moved after the send and has been quiet since, with
      // no generation running: a reply arrived but its turn never mounted
      // (virtualised window), so length/count evidence stayed flat. That is
      // a finished turn, not a missing reply.
      if (state.lastChangeAt > state.sentAt + config.MIN_TURN_MS &&
          now - state.lastChangeAt >= config.SETTLE_MS) return true;
      pause('no-reply');
      return false;
    }
    return now - state.lastChangeAt >= config.SETTLE_MS;
  }

  /* ------------------------------------------------------------------- tick */

  var LEASE_TTL_MS = 15000;
  var LEASE_REFRESH_MS = 4000;
  var claimingFor = null; // lease name with a claim already in flight

  /* Two tabs on the same conversation must not both send. The lease is renewed
   * by whoever holds it; a passive tab picks the queue up once it goes stale. */
  function dropLease() {
    if (state.leaseScope) S.release(state.leaseScope, S.tabId());
    state.leaseScope = null;
    state.leaseExpiresAt = 0;
    state.leaseAt = 0;
    state.passive = false;
    state.elsewhere = false;
    state.note = '';
  }

  /* New chats in different tabs share an address without being one chat. */
  function leaseName(scope, tab) {
    return scope.provisional ? scope.key + '#' + (tab || S.tabId()) : scope.key;
  }

  function leaseAnswer(scope, result) {
    if (!state.scope || state.scope.key !== scope.key) return;
    var mine = result.mine;
    var name = leaseName(scope);
    var was = state.passive;
    var had = state.leaseScope;
    state.passive = !mine;
    // A failed claim says nothing about the other tab: what was locked stays so.
    if (!result.failed) state.elsewhere = !mine;
    state.leaseScope = mine ? name : null;
    if (mine) {
      state.leaseConfirmedAt = Date.now();
      // Gate on when the stored lease actually expires, not on when a slow
      // claim happened to answer.
      state.leaseExpiresAt = result.expires || state.leaseConfirmedAt + LEASE_TTL_MS;
    } else state.leaseExpiresAt = 0;
    state.note = mine ? '' : result.failed ? 'Browser storage is failing: nothing will be sent'
      : 'Another tab is sending this conversation';
    // Taking over from a tab that vanished mid-send: never resend that blindly.
    if (mine && (!state.paused || state.reason === 'manual') && foreignWasSending() &&
        !settleWasSending()) pause('restored');
    if (was !== state.passive) render();
    if (mine) kick(); // a send held only by the lease-age gate goes now
  }

  function refreshLease() {
    var scope = state.scope;
    if (!scope) return;
    if (!pending()) {
      // An empty tab must not block the queue in another tab.
      dropLease();
      return;
    }
    var now = Date.now();
    if (now - state.leaseAt < LEASE_REFRESH_MS) return;
    // One claim at a time per lease: under slow storage, queueing a claim
    // every 4s grows a backlog that renews leases for chats already left.
    // A token, not just the name: after A→B→A a stale claim for A must not
    // clear the guard of the claim now in flight for A.
    if (claimingFor && claimingFor.name === leaseName(scope)) return;
    var claimToken = { name: leaseName(scope) };
    claimingFor = claimToken;
    state.leaseAt = now;
    S.claim(leaseName(scope), S.tabId(), LEASE_TTL_MS).then(function (result) {
      if (claimingFor === claimToken) claimingFor = null;
      leaseAnswer(scope, result);
    }, function () {
      if (claimingFor === claimToken) claimingFor = null;
      leaseAnswer(scope, { mine: false, failed: true });
    });
  }

  function tick() {
    if (!state.scope) return; // not restored yet
    var now = Date.now();
    // The tab was hidden, frozen or throttled: wall-clock deadlines must not
    // expire while nobody was watching. Shift them by the gap and let the
    // page re-render before judging delivery or a missing reply.
    if (state.lastTickAt && Math.abs(now - state.lastTickAt) > 10000) {
      var gap = now - state.lastTickAt - config.TICK_MS;
      var headItem = head();
      if (headItem && headItem.sentAt) headItem.sentAt += gap;
      if (state.sentAt) state.sentAt += gap;
      // Promotion window (new chat getting its id) and the missing-composer
      // grace must not expire while frozen either; navAt shifts with
      // submittedAt so their order is preserved.
      if (state.submittedAt) state.submittedAt += gap;
      if (state.navAt) state.navAt += gap;
      if (state.missingSince) state.missingSince += gap;
      if (state.draft && state.draft.emptyAt) state.draft.emptyAt += gap;
      if (state.draft && state.draft.editedAt) state.draft.editedAt += gap;
      if (headItem && headItem.submitAt) headItem.submitAt += gap;
      if (headItem && headItem.lastPressAt) headItem.lastPressAt += gap;
      if (state.lastSendAt) state.lastSendAt += gap;
      if (state.nextSendAt) state.nextSendAt += gap;
      if (state.switchedAt) state.switchedAt += gap;
      state.sentLog.forEach(function (entry) { entry.at += gap; });
      state.leaseAt = 0; // re-claim at once; the old lease lapsed while away
      // Until the claim answers, this tab must not send on the stale lease:
      // another tab may have taken over and sent the head meanwhile.
      state.leaseScope = null;
      state.leaseExpiresAt = 0;
      state.passive = true;
      // Busy evidence for a beat, but not transcript-change evidence: a
      // synthetic change must not satisfy turnFinished's reply rescue.
      state.wakeAt = now;
    }
    state.lastTickAt = now;
    D.invalidate();
    pruneSentLog();
    syncScope();
    refreshDraft();
    refreshLease();

    var generation = D.generating();
    var text = D.transcriptText();
    var key = U.hash(text);
    // The first reading is the baseline, not "the page just changed": otherwise
    // everything typed in the two seconds after a page load would be queued.
    if (!state.transcriptSeen) {
      state.transcriptSeen = true;
      state.lastTranscriptKey = key;
    } else if (key !== state.lastTranscriptKey) {
      state.lastTranscriptKey = key;
      state.lastChangeAt = now;
      if (state.awaitTurn && text.length > state.replyBaseline) state.sawReply = true;
    }
    if (inFlight() && text.length > state.replyBaseline) state.sawReply = true;
    // A virtualised transcript may not grow in length as the window slides,
    // and a reply can finish while the tab is away: an answer turn that was
    // not there at send time, or generation itself, is reply evidence too.
    if ((state.awaitTurn || inFlight()) &&
        (generation.active || D.answerCount() > state.answersAtSend)) state.sawReply = true;
    if (state.loading) {
      render();
      return;
    }

    // Auto-pause conditions. Errors only matter while we are expecting a reply.
    if (!state.paused && !state.passive && pending()) {
      if (D.limitVisible(seenNotices)) pause('usage-limit');
      else if (D.errorVisible(seenNotices) && (state.awaitTurn || inFlight())) pause('error');
    }

    // The send ladder owns the head until it finishes.
    if (state.busy) {
      render();
      return;
    }

    var item = head();
    if (item && item.status !== 'pending') {
      // Carried to a new address: nothing here proves delivery until this is
      // known to be the chat that message started.
      if (state.verifyText !== null && startedWith(state.verifyText)) verified();
      if (state.verifyText !== null) {
        if (!state.paused && now - item.sentAt > config.SEND_CONFIRM_MS) {
          item.status = 'unconfirmed';
          item.mark = Date.now();
          pause('moved');
        }
      } else if (!confirmIfDelivered() && !state.paused) {
        // The page emptied the box and then something only a send causes
        // happened: generation started, or a user/answer turn appeared.
        // In a long, virtualised chat the message itself may never mount
        // in the visible window, so its text cannot be the only proof.
        if (item.taken && (generation.active ||
            D.answerCount() > item.answersBefore ||
            D.userTurns().length > (item.turnsBefore || 0) ||
            D.transcriptLength() > item.lengthBefore)) {
          accept(item, generation.active || replyArrived(item));
        } else if (now - item.sentAt > config.SEND_CONFIRM_MS) {
          item.status = 'unconfirmed';
          item.mark = Date.now();
          pause(D.limitVisible(seenNotices) ? 'usage-limit' : 'unconfirmed');
        }
      }
      render();
      return;
    }

    // A followed queue is checked once the new page has had time to render, not
    // only at its first send: one left unchecked is held (see leave).
    if (state.verifyText !== null && now - state.switchedAt >= config.SETTLE_MS &&
        startedWith(state.verifyText)) verified();

    state.userTurns = D.userTurns().length;

    if (state.passive) {
      render();
      return;
    }

    if (D.composer()) state.missingSince = 0;
    else if (pending() && !state.paused) noteMissing();

    if (state.paused) {
      state.hold = '';
      render();
      return;
    }

    if (state.awaitTurn) {
      state.hold = 'for the reply to finish';
      if (!turnFinished(generation)) {
        render();
        return;
      }
      state.awaitTurn = false;
      state.sawReply = false;
      state.direct = false;
    }
    state.hold = '';

    if (!pending()) {
      render();
      return;
    }
    if (now - state.lastSendAt < config.MIN_GAP_MS) {
      render();
      return;
    }
    // isBusy also covers pages with no stop marker: the chat is still moving.
    if (isBusy()) {
      state.hold = generation.active ? 'for ChatGPT (' + generation.why + ' marker)' : 'for the chat to stop changing';
      render();
      return;
    }
    if (now < (state.nextSendAt || 0)) {
      state.hold = state.retryNote;
      render();
      return;
    }
    // Never send the message the user is currently editing.
    if (!state.draft && P.editing && P.editing() === state.items[0].id) {
      render();
      return;
    }
    // Not before this tab is confirmed as the one that sends, recently:
    // a hung claim must not leave a stale lease usable past its TTL.
    if (state.leaseScope !== leaseName(state.scope) ||
        now > state.leaseExpiresAt - 1000) {
      render();
      return;
    }

    // Someone else's send may already have gone out.
    if (foreignWasSending() && !settleWasSending()) {
      pause('restored');
      return;
    }
    if (state.verifyText !== null) {
      if (!startedWith(state.verifyText)) {
        pause('moved');
        return;
      }
      verified();
    }

    // Nothing is typed over a waiting draft, not even what is ahead of it.
    if (state.draft) {
      if (draftIndex()) state.hold = 'earlier messages need the message box';
      else sendDraft();
      render();
      return;
    }

    attemptSend(state.items[0]);
    render();
  }

  var kickTimer = null;
  function kick() {
    if (kickTimer) return;
    kickTimer = setTimeout(function () {
      kickTimer = null;
      tick();
    }, 30);
  }

  /* ----------------------------------------------------------------- render */

  function reasonText() {
    if (!state.reason) return '';
    return REASONS[state.reason] || 'Paused.';
  }

  function statusText(generation) {
    if (state.paused) return 'Paused';
    if (state.passive) return state.note || 'Another tab is sending this conversation';
    var item = head();
    if (item && item.status !== 'pending') return 'Waiting for the message to appear…';
    if (state.draft && state.draft.sending) return 'Waiting for the message to appear…';
    if (pending() && state.hold) return 'Waiting: ' + state.hold;
    if (pending()) return pending() + ' queued';
    return 'Idle';
  }

  function anchorRect() {
    var editor = D.composer();
    if (!editor) return null;
    var region = D.container(editor) || editor;
    var rect = region.getBoundingClientRect();
    if (!rect || !rect.width) return null;
    return { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
  }

  /* What the panel's rows were last drawn from. */
  var drawn = { scope: null, ids: Object.create(null) };

  function render() {
    // A restored debuggable pause has no report yet: build it once, so
    // Copy debug info never copies an empty box.
    if (state.reason && DEBUGGABLE[state.reason] && !state.debug) {
      state.debug = buildDebug(state.reason);
    }
    drawn = { scope: state.scope, ids: idsOf(state.items) };
    var rows = state.items.map(function (item) {
      return { id: item.id, text: item.text, status: lockedElsewhere(item) ? 'sending' : item.status };
    });
    if (state.draft) {
      drawn.ids[state.draft.id] = true;
      rows.splice(draftIndex(), 0, { id: state.draft.id, text: state.draft.text,
        status: state.draft.sending ? 'sending' : 'pending', draft: true });
    }
    var generation = D.generating();
    // A draft behind queued messages holds the box they need: only the user can
    // break that, so it must show on the folded chip too.
    var stuck = !!state.draft && !state.paused && !state.passive &&
      draftIndex() > (inFlight() ? 1 : 0);
    var view = {
      items: rows,
      stuckText: stuck ? 'Earlier messages need the message box. Press ▲ on the draft until it is next to send.' : '',
      paused: state.paused,
      reasonText: reasonText(),
      debuggable: !!(state.reason && DEBUGGABLE[state.reason]),
      debug: state.debug,
      statusText: state.note || statusText(generation),
      warn: state.paused,
      warning: state.warning,
      warningDismissible: !!warnings.other,
      sent: state.sentLog.map(function (entry) { return { text: entry.text }; }),
      chipOnly: state.chipOnly,
      collapsed: state.collapsed,
      passive: state.passive,
      loading: state.loading,
      scopeKey: state.scope ? state.scope.key : '',
      addEpoch: state.addEpoch,
      addEpochAt: state.addEpochAt,
      anchor: anchorRect()
    };
    P.render(view);
  }

  /* ------------------------------------------------------------ debug output */

  function selectorChecks() {
    var checks = [];
    ['composer', 'send', 'stop', 'transcript', 'userTurn'].forEach(function (group) {
      FQ_SELECTORS[group].forEach(function (entry) {
        var count = 0;
        var visible = 0;
        try {
          var nodes = document.querySelectorAll(entry.selector);
          count = nodes.length;
          for (var i = 0; i < nodes.length; i += 1) if (D.isVisible(nodes[i])) visible += 1;
        } catch (error) {
          count = -1;
        }
        checks.push({ group: group, selector: entry.selector, verified: entry.verified, matches: count, visible: visible });
      });
    });
    return checks;
  }

  /* Structural snapshot with every text node and every value removed, so the
   * queued messages can never end up in a debug report. */
  function sanitize(root, limit) {
    if (!root) return '';
    var out = [];
    var nodes = 0;
    var keep = ['id', 'role', 'type', 'name', 'disabled', 'hidden', 'contenteditable',
      'aria-disabled', 'aria-busy', 'aria-expanded', 'data-testid', 'data-test',
      'data-turn', 'data-message-author-role', 'data-state', 'data-is-streaming', 'data-streaming'];
    function walk(node, depth) {
      if (nodes > 4000 || depth > 14) return;
      nodes += 1;
      if (node.nodeType === 3) return;                  // drop all text
      if (node.nodeType !== 1) return;
      var tag = node.tagName.toLowerCase();
      var attrs = [];
      function attr(name, value) {
        attrs.push(name + '="' + redactIds(value).slice(0, 60).replace(/"/g, '&quot;') + '"');
      }
      keep.forEach(function (name) {
        var value = node.getAttribute(name);
        if (value !== null) attr(name, value);
      });
      var cls = node.getAttribute('class');
      if (cls) attr('class', cls.replace(/\s+/g, ' '));
      var open = '<' + tag + (attrs.length ? ' ' + attrs.join(' ') : '') + '>';
      out.push(open);
      if (tag === 'svg' || tag === 'path' || tag === 'use' || tag === 'img' || tag === 'input') {
        out.push('</' + tag + '>');
        return;
      }
      for (var i = 0; i < node.childNodes.length; i += 1) walk(node.childNodes[i], depth + 1);
      out.push('</' + tag + '>');
    }
    walk(root, 0);
    var html = out.join('');
    if (html.length > limit) html = '…' + html.slice(html.length - limit);
    // Belt and braces: scrub any queued text that somehow survived.
    var scrub = state.items.map(function (item) { return item.text; });
    if (state.draft) scrub.push(state.draft.text, state.draft.box);
    scrub.push(state.submittedText);
    state.sentLog.forEach(function (entry) { scrub.push(entry.text); });
    scrub.forEach(function (text) {
      var needle = U.flatten(text);
      if (needle && needle.length > 3) {
        while (html.indexOf(needle) !== -1) html = html.split(needle).join('[redacted]');
      }
    });
    return html;
  }

  /* Conversation, GPT and project ids help nobody debug a selector. */
  function redactIds(value) {
    return String(value)
      // A GPT slug is identifying too, not only its g- id.
      .replace(/(\/g\/)[^/]+(?=\/|$)/g, '$1[id]')
      .replace(/(\/c\/|\/g\/|\/share\/|\/projects\/|conversation:)[A-Za-z0-9_-]{6,}/g, '$1[id]')
      // The same ids where they turn up inside an attribute.
      .replace(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi, '[id]')
      // By length alone: a GPT id need not have a digit or mixed case.
      .replace(/\bg-(?:p-)?[A-Za-z0-9]{8,}/g, '[id]');
  }

  function buildDebug(code) {
    var editor = D.composer();
    var region = editor ? D.container(editor) : null;
    var root = region || document.querySelector(X.main) || document.body;
    var testids = [];
    try {
      var marked = document.querySelectorAll(X.anyTestId);
      for (var i = 0; i < marked.length && testids.length < 40; i += 1) {
        var value = redactIds(marked[i].getAttribute('data-testid'));
        if (testids.indexOf(value) === -1) testids.push(value);
      }
    } catch (error) { /* ignore */ }

    var report = {
      tool: 'chatgpt-queue',
      version: VERSION,
      at: new Date().toISOString(),
      // No query or fragment: they can carry prompt text.
      url: location.origin + redactIds(location.pathname),
      scope: state.scope ? redactIds(state.scope.key) : null,
      reason: code || state.reason,
      failed: {
        composerFound: !!editor,
        composerTag: editor ? editor.tagName.toLowerCase() : null,
        sendButtonFound: editor ? !!D.sendButton(editor) : false,
        transcriptRoot: D.transcriptRoot() ? D.transcriptRoot().tagName.toLowerCase() : null
      },
      checks: selectorChecks(),
      page: {
        readyState: document.readyState,
        dataTestIds: testids,
        userTurns: D.userTurns().length,
        hasMain: !!document.querySelector(X.main)
      },
      queue: state.items.map(function (item) {
        // Lengths only: the report must never contain the message text.
        return { status: item.status, characters: item.text.length, lines: item.text.split('\n').length };
      }),
      htmlAroundMessageBox: sanitize(root, 6000)
    };
    try {
      return JSON.stringify(report, null, 2);
    } catch (error) {
      return '{"tool":"chatgpt-queue","error":"could not serialise debug report"}';
    }
  }

  /* ------------------------------------------------------------------- init */

  var QUEUE_ACTIONS = { up: 1, down: 1, 'delete': 1, edit: 1, 'edit-open': 1, pause: 1, resume: 1, add: 1 };

  function handleAction(action, payload) {
    var id = payload && payload.id;
    if (QUEUE_ACTIONS[action] && state.scope) {
      // The URL may have moved on since these rows were drawn.
      syncScope();
      // Unless the queue followed the chat, the click was for one now off screen.
      if (drawn.scope !== state.scope &&
          !state.items.some(function (item) { return drawn.ids[item.id]; })) {
        render();
        return;
      }
    }
    if (action === 'edit-open') { if (P.openEditor) P.openEditor(id); }
    else if (action === 'up') move(id, -1);
    else if (action === 'down') move(id, 1);
    else if (action === 'delete') remove(id);
    else if (action === 'edit') editItem(id, payload.text);
    else if (action === 'pause') pause('manual');
    else if (action === 'resume') resume();
    else if (action === 'toggle') {
      // The header arrow folds the panel into the corner chip and back.
      state.chipOnly = !state.chipOnly;
      state.toggledAt = Date.now();
      render();
    }
    else if (action === 'open') {
      state.chipOnly = false;
      state.toggledAt = Date.now();
      render();
    }
    else if (action === 'add') {
      var text = payload && payload.text ? String(payload.text).trim() : '';
      if (text) add(text);
    }
    else if (action === 'dismiss-warning') {
      // Save/load warnings stay until they are actually resolved.
      delete warnings.other;
      showWarnings();
      render();
    }
  }

  function start() {
    S.tabId(); // claim the identity before this tab can be duplicated
    // Scope now, not after async restore: Enter before the stored queue
    // arrives must queue behind it, not send ahead of it.
    state.scope = D.scope();
    state.switchedAt = Date.now();
    state.switchedRealAt = state.switchedAt;
    S.watch(adopt);
    S.device(); // resolve identity even if watch had no event API
    P.init(handleAction);
    if (S.deviceFallback && S.deviceFallback()) {
      warn('Site storage is blocked, so queues cannot survive a reload or be ' +
        'shared between tabs. Allow site data for chatgpt.com to fix this.', 'device');
    }
    var begin = function () {
      render();
      setInterval(tick, config.TICK_MS);
      tick();
    };
    S.loadUi().then(function (ui) {
      state.collapsed = ui.collapsed === true;
      return restore();
    }).then(begin, begin);
  }

  /* The user pressed Stop while we were waiting for a reply. */
  function noteUserStop() {
    syncScope(); // the Stop belongs to the page on screen
    if (!pending()) {
      state.awaitTurn = false;
      return;
    }
    if (state.paused) return;
    pause('stopped');
  }

  /* One warning per kind, so that clearing one leaves the others up. */
  var warnings = {};

  function showWarnings() {
    state.warning = Object.keys(warnings).map(function (kind) { return warnings[kind]; }).join(' ');
  }

  /* A problem the queue cannot fix by itself, shown in the panel banner. */
  function warn(text, kind) {
    kind = kind || 'other';
    if (warnings[kind] === text) return;
    warnings[kind] = text;
    showWarnings();
    // The banner offers "Copy debug info": have the report ready.
    state.debug = buildDebug('warning');
    render();
  }

  function clearWarning(kind) {
    if (!warnings[kind]) return;
    delete warnings[kind];
    showWarnings();
    render();
  }

  function noteNavigation() {
    state.navAt = Date.now();
  }

  return {
    start: start,
    isBusy: isBusy,
    shouldQueue: shouldQueue,
    noteDirectSend: noteDirectSend,
    settleDirectSend: settleDirectSend,
    sendingText: function () {
      if (!state.busy) return null;
      if (state.draft && state.draft.sending) return state.draft.box;
      return head() ? head().text : null;
    },
    holdDraft: holdDraft,
    checkDraft: checkDraft,
    queueLength: function () { return state.items.length; },
    warn: warn,
    tick: tick,
    kick: kick,
    add: add,
    noteUserStop: noteUserStop,
    noteNavigation: noteNavigation,
    state: state,
    buildDebug: buildDebug,
    config: config,
    version: VERSION
  };
})();
