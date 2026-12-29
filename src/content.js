/* Bootstrap: keyboard capture, observers and the heartbeat that keeps the queue
 * moving even when the tab is in the background.
 *
 * The rule:
 *   - ChatGPT idle and nothing queued: Enter is not touched, the page sends.
 *   - A reply running (or messages already waiting): Enter queues, and the
 *     queue sends them one at a time, each after the previous reply.
 *   - Alt+Enter always queues.
 * Shift+Enter still inserts a newline, and an empty message box is not touched.
 */
(function () {
  'use strict';

  var U = FQ_UTIL;
  var D = FQ_DOM;
  var E = FQ_ENGINE;
  var X = FQ_STRUCTURE;

  /* ChatGPT is free: leave the event alone so the page sends it itself. */
  function letThrough(editor, text, icon) {
    if (!text.trim() && !D.hasAttachments(editor) && !D.hasAtoms(editor)) return;
    var token = E.noteDirectSend(D.plainDraft(editor));
    setTimeout(function () {
      var box = D.composer();
      // Still there: the page did not send (menu choice, newline).
      var kept = !!box && (text.trim()
        ? U.normalize(D.readBest(box)) === U.normalize(text)
        : D.hasAttachments(box) || D.hasAtoms(box));
      E.settleDirectSend(token, !kept, icon);
    }, 600);
  }

  function swallow(event) {
    event.preventDefault();
    event.stopImmediatePropagation();
    return true;
  }

  function queueIt(editor, event, force, icon) {
    var text = D.readBest(editor);
    // Files and inline pills have no plain-text form.
    var rich = D.hasAttachments(editor) || D.hasAtoms(editor);
    if (!text.trim() && !rich) return false;
    // The box holds the message the queue is sending right now.
    var sending = E.sendingText();
    if (sending !== null && U.normalize(sending) === U.normalize(text)) return swallow(event);
    // A rich draft is being sent: Enter marks the next one, never clears
    // the box and queues an edited copy of the draft still in flight.
    // Paused, with different text in the box, it is a new message instead:
    // swallowing it would lose it into a watch that may run 45s.
    if (E.state.draft && E.state.draft.sending &&
        !(E.state.paused && U.normalize(text) !== U.normalize(E.state.draft.box))) {
      swallow(event);
      E.holdDraft();
      return true;
    }
    // Files and pills wait behind queued messages exactly as text does.
    if (!force && !E.shouldQueue(editor)) {
      letThrough(editor, text, icon);
      return false;
    }
    swallow(event);
    if (rich) {
      // It stays in the box; the queue presses Send when its turn comes.
      E.holdDraft();
      return true;
    }
    D.clearComposer(editor);
    // Queueing what is still in the box would send it twice.
    if (!D.forceClear(editor)) {
      E.warn('The message box could not be cleared, so nothing was queued.');
      return true;
    }
    E.add(text.trim(), true);
    return true;
  }

  /* ------------------------------------------------------------- keyboard */

  function onKeyDown(event) {
    if (event.defaultPrevented) return;
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key !== 'Enter' && event.keyCode !== 13) return;
    // Queue on plain Enter and Alt+Enter. Shift+Enter keeps its newline.
    if (event.shiftKey) return;
    if (D.isInternal()) return;

    var editor = D.editorNear(event.target);
    if (!editor) return;
    // Ctrl/Cmd+Enter is ChatGPT's own "send now": not touched, only tracked,
    // unless the box holds the message the queue is sending this moment.
    // AltGr reports as Ctrl+Alt on some layouts: that is Alt+Enter, queueing.
    var altGraph = !!(event.getModifierState && event.getModifierState('AltGraph'));
    if ((event.ctrlKey || event.metaKey) && !altGraph) {
      var text = D.readBest(editor);
      var sending = E.sendingText();
      if (sending !== null && U.normalize(sending) === U.normalize(text)) swallow(event);
      else letThrough(editor, text, '');
      return;
    }
    // Alt+Enter always queues. The icon is learned only from a button known
    // to be Send, never from a guess by position.
    var button = D.sendButton(editor);
    queueIt(editor, event, event.altKey, D.isMarkedSend(button) ? D.iconOf(button) : '');
  }

  /* ---------------------------------------------------------- send control */

  function onSendClick(event) {
    if (D.isInternal() || event.defaultPrevented) return;
    var target = event.target;
    if (!target || target.nodeType !== 1 || typeof target.closest !== 'function') return;
    var control = target.closest(X.anyButton);
    if (!control) return;

    // The composer's own controls only: not the Send of a message being edited.
    var editor = D.composer() || D.editorIn(control.closest(X.form));
    if (!editor) return;
    var region = D.scopeRegion(editor);
    if (region && region !== document && !region.contains(control)) return;
    if (!D.isSendControl(control, editor)) return;
    // Same button showing another icon (Stop): never turn that click into a queue.
    var icon = D.iconOf(control);
    if (E.state.sendIcon && icon !== E.state.sendIcon && !control.matches(X.sendish) &&
        !D.isMarkedSend(control)) return;
    queueIt(editor, event, false, D.isMarkedSend(control) ? icon : '');
  }

  /* A link to another page of the app: the next URL change is the user's doing. */
  function onNavClick(event) {
    if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    var target = event.target;
    var link = target && typeof target.closest === 'function' && target.closest('a[href]');
    if (!link || link.target === '_blank') return;
    // By queue scope, so a route that differs only in its query counts too.
    if (link.origin === location.origin && D.scope(link.href).key !== D.scope().key) E.noteNavigation();
  }

  /* ---------------------------------------------------------------- stop */

  function onStopClick(event) {
    if (D.isInternal()) return;
    var target = event.target;
    if (!target || target.nodeType !== 1 || typeof target.closest !== 'function') return;
    // The click can land on the button's padding, not on the icon that names it.
    var control = target.closest(X.anyButton);
    if (!control || !D.isStopControl(control)) return;
    // A Stop elsewhere on the page is not this chat's reply being stopped.
    var editor = D.composer();
    var region = editor && D.scopeRegion(editor);
    var root = D.transcriptRoot();
    if ((region && region !== document && region.contains(control)) ||
        (root && root.contains(control)) || root === document.body) E.noteUserStop();
  }

  var watched = null;
  var sizes = typeof ResizeObserver === 'function'
    ? new ResizeObserver(function () { reposition(); }) : null;

  function reposition() {
    var editor = D.composer();
    var region = editor ? D.container(editor) : null;
    // A growing draft moves the top edge of the box with no resize or scroll.
    if (sizes && region !== watched) {
      sizes.disconnect();
      if (region) sizes.observe(region);
      watched = region;
    }
    var rect = region && region.getBoundingClientRect();
    FQ_PANEL.place(rect && rect.width ? {
      left: rect.left, top: rect.top, width: rect.width, height: rect.height
    } : null);
  }

  var follow = U.throttle(reposition, 100);

  /* Mutation-driven work runs inline instead of through a timer: a background
   * tab has its timers throttled, but DOM mutations still arrive, so the queue
   * keeps up with a reply that is streaming in a tab nobody is looking at. */
  var lastPump = 0;

  var pumpTimer = null;
  function pump() {
    var now = Date.now();
    if (now < lastPump) lastPump = 0; // clock went backwards: not a burst
    if (now - lastPump < 200) {
      // Trailing call: the last mutation of a burst must not be dropped.
      if (!pumpTimer) pumpTimer = setTimeout(function () { pumpTimer = null; pump(); }, 200);
      return;
    }
    lastPump = now;
    D.invalidate();
    E.tick();
  }

  function observe() {
    var observer = new MutationObserver(function (records) {
      for (var i = 0; i < records.length; i += 1) {
        var record = records[i];
        var host = document.getElementById('fq-root');
        if (host && record.target === host) continue;
        pump();
        follow(); // the composer may have moved or been replaced
        return;
      }
    });
    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: [
        'data-is-streaming', 'data-streaming', 'aria-busy', 'aria-disabled',
        'disabled', 'data-testid', 'hidden', 'data-message-author-role', 'data-turn'
      ]
    });
  }

  function boot() {
    // A failure in here must never take the keyboard channel down with it.
    try {
      E.start();
    } catch (error) {
      console.error('[chatgpt-queue] could not start the queue', error);
    }
    observe();
    window.addEventListener('scroll', follow, { capture: true, passive: true });
    window.addEventListener('resize', follow);
  }

  window.addEventListener('keydown', onKeyDown, true);
  // An emptied box calls off a draft that was waiting to be sent.
  ['input', 'keyup', 'cut'].forEach(function (type) {
    document.addEventListener(type, function (event) {
      if (event.isTrusted && E.state.draft) setTimeout(E.checkDraft, 0);
    }, true);
  });
  document.addEventListener('click', onSendClick, true);
  document.addEventListener('click', onStopClick, true);
  document.addEventListener('click', onNavClick, true);
  window.addEventListener('popstate', function (event) {
    if (event.isTrusted) E.noteNavigation(); // Back and Forward
  });

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }

  /* Handy for manual debugging in the console and for the test harness. */
  window.__FQ = {
    engine: E, dom: D, util: U, storage: FQ_STORAGE, panel: FQ_PANEL,
    queueIt: queueIt
  };
})();
