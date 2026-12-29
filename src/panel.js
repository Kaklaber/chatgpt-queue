/* The queue panel. Rendered inside a shadow root attached to #fq-root so page
 * styles cannot leak in and our styles cannot leak out. */
var FQ_PANEL = (function () {
  'use strict';

  var U = FQ_UTIL;
  var host = null;
  var shadow = null;
  var els = {};
  var onAction = function () {};
  var editingId = null;
  var lastView = null;
  var lastAnchor = null;
  var listKey = '';          // what the list currently shows
  var lastAddEpoch = null;
  var addEditedAt = 0;   // when Add text was last typed
  var editingAt = 0;     // when the open editor was opened
  var copyTimer = null;
  var openRows = new Set();  // rows the user expanded
  var panelObserver = null;
  var wasCollapsed = null;

  var CSS = [
    ':host{all:initial}',
    '*{box-sizing:border-box}',
    /* A display:flex rule would otherwise defeat the [hidden] attribute. */
    '[hidden]{display:none !important}',
    '.panel{font:12px/1.35 ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;',
    'color:#e8e8e8;background:#1d1d1df2;border:1px solid #ffffff1f;border-radius:12px;',
    'box-shadow:0 8px 28px #0000005c;overflow:auto;backdrop-filter:blur(8px);',
    'display:flex;flex-direction:column}',
    '.head{display:flex;align-items:center;gap:6px;padding:6px 8px;background:#ffffff0a}',
    '.title{font-weight:600;letter-spacing:.02em}',
    '.count{min-width:16px;padding:0 5px;border-radius:8px;background:#ffbe38;color:#1a1a1a;',
    'font-weight:700;text-align:center}',
    '.status{color:#a8a8a8;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;flex:1 1 auto}',
    '.status.warn{color:#ffbe38}',
    'button{font:inherit;color:inherit;background:#ffffff14;border:1px solid #ffffff1f;',
    'border-radius:7px;padding:2px 6px;cursor:pointer;line-height:1.2}',
    'button:hover:not(:disabled){background:#ffffff26}',
    'button:disabled{opacity:.35;cursor:default}',
    'button.primary{background:#ffbe38;color:#1a1a1a;border-color:#ffbe38;font-weight:600}',
    '.body{flex:1 1 auto;min-height:0;max-height:min(46vh,380px);overflow:auto}',
    'ol{margin:0;padding:4px 6px;list-style:none;display:flex;flex-direction:column;gap:4px}',
    '.item{display:flex;gap:6px;align-items:flex-start;padding:5px 6px;border-radius:8px;',
    'background:#ffffff0a;border:1px solid transparent}',
    '.item.sending{opacity:.62}',
    '.item.unconfirmed{border-color:#ff6b6b80;background:#ff6b6b1a}',
    '.idx{color:#8b8b8b;font-variant-numeric:tabular-nums;padding-top:1px;flex:0 0 auto}',
    '.text{flex:1 1 auto;white-space:pre-wrap;word-break:break-word;max-height:3.9em;overflow:hidden}',
    '.item.open .text{max-height:none;overflow:visible}',
    '.actions{display:flex;gap:3px;flex:0 0 auto}',
    '.actions button{padding:1px 5px}',
    '.empty{padding:8px;color:#9a9a9a}',
    '.empty code{background:#ffffff14;padding:0 4px;border-radius:4px;color:#ffbe38}',
    '.reason{display:flex;gap:8px;align-items:flex-start;margin:0 6px 6px;padding:6px 8px;',
    'border-radius:8px;background:#ffbe381f;border:1px solid #ffbe3859;color:#ffd98a}',
    '.reason span{flex:1 1 auto}',
    '.foot{display:flex;gap:6px;padding:6px;border-top:1px solid #ffffff14;background:#ffffff05}',
    'textarea{width:100%;font:12px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace;',
    'color:#e8e8e8;background:#111;border:1px solid #ffffff2b;border-radius:7px;padding:5px;resize:vertical}',
    '.editor{padding:5px 6px;display:flex;flex-direction:column;gap:4px}',
    '.editor .row{display:flex;gap:4px;justify-content:flex-end}',
    '.note{opacity:.75}',
    '.debug{margin:0 6px 6px;max-height:34vh}',
    /* ChatGPT's own theme toggle is independent of prefers-color-scheme, so the
       panel samples the page background instead of trusting the media query. */
    '.panel.light{color:#1f1f1f;background:#fffffff2;border-color:#00000024}',
    '.panel.light .head{background:#00000006}',
    '.panel.light .status{color:#5d5d5d}',
    '.panel.light .count{background:#c98a00;color:#fff}',
    '.panel.light button{background:#0000000a;border-color:#0000001f}',
    '.panel.light button:hover:not(:disabled){background:#00000014}',
    '.panel.light button.primary{background:#c98a00;color:#fff;border-color:#c98a00}',
    '.panel.light .item{background:#00000006}',
    '.panel.light .idx{color:#6b6b6b}',
    '.panel.light .empty{color:#6b6b6b}',
    '.panel.light textarea{color:#1f1f1f;background:#fff;border-color:#00000026}',
    '.panel.light .foot{background:#00000005;border-top-color:#0000001a}',
    '.panel.light .reason{background:#fff3d6;border-color:#e0a80066;color:#7a5200}',
    '.panel.light .item.unconfirmed{background:#ff000012;border-color:#c6282866}',
    /* Corner chip: the collapsed state, and the only proof the extension is
       alive on a page where nothing is queued. */
    '.chip{position:fixed;display:inline-flex;align-items:center;',
    'gap:6px;padding:5px 10px;border-radius:999px;font:600 11px/1.2 ui-sans-serif,system-ui,',
    '-apple-system,"Segoe UI",Roboto,sans-serif;color:#e8e8e8;background:#242424e6;',
    'border:1px solid #ffffff26;box-shadow:0 3px 14px #00000059;cursor:pointer;',
    'opacity:.6;transition:opacity .15s;pointer-events:auto}',
    '.chip:hover{opacity:1}',
    '.chip .dot{width:6px;height:6px;border-radius:50%;background:#8b8b8b}',
    '.chip.live .dot{background:#4ade80}',
    '.chip.alert .dot{background:#ffbe38}',
    '.chip .n{min-width:14px;padding:0 4px;border-radius:7px;background:#ffbe38;color:#1a1a1a;text-align:center}',
    '.chip.light{color:#1f1f1f;background:#ffffffe6;border-color:#00000026}',
    '.chip.light .n{background:#c98a00;color:#fff}',
    '.add{flex:1 1 auto;min-width:60px;font:inherit;font-size:11px;color:inherit;',
    'background:#ffffff0f;border:1px solid #ffffff26;border-radius:7px;padding:3px 6px}',
    '.add::placeholder{color:#8b8b8b}',
    '.panel.light .add{background:#00000008;border-color:#00000026}',
    '.reason button.x{padding:0 5px}',
    /* Recently delivered messages stay visible for a moment, so it is obvious
       the queue did the work and not ChatGPT. */
    '.item.sent{opacity:.6}',
    '.tick{flex:0 0 auto;color:#4ade80;font-weight:700}',
    'button:focus-visible,.text:focus-visible,.item:focus-visible{outline:2px solid #ffbe38;outline-offset:1px}',
    '.panel.light .tick{color:#0f9d58}'
  ].join('');

  /* Light or dark, decided from the page's own background colour. */
  function pageTheme() {
    var nodes = [document.body, document.documentElement];
    for (var i = 0; i < nodes.length; i += 1) {
      if (!nodes[i]) continue;
      var style = window.getComputedStyle(nodes[i]);
      var match = /rgba?\(([^)]+)\)/.exec(style.backgroundColor || '');
      if (!match) continue;
      var parts = match[1].split(',').map(function (part) { return parseFloat(part); });
      var alpha = parts.length > 3 ? parts[3] : 1;
      if (alpha < 0.5) continue;
      var luma = (0.2126 * parts[0] + 0.7152 * parts[1] + 0.0722 * parts[2]) / 255;
      return luma < 0.5 ? 'dark' : 'light';
    }
    return window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
  }

  function build() {
    if (host && host.isConnected) return;
    host = document.createElement('div');
    host.id = 'fq-root';
    host.setAttribute('data-fq', 'panel');
    host.style.cssText = [
      'position:fixed', 'z-index:2147483000', 'left:0', 'right:auto', 'bottom:0',
      'width:360px', 'pointer-events:none', 'display:none'
    ].join(';');
    document.documentElement.appendChild(host);
    shadow = host.attachShadow({ mode: 'open' });

    var style = document.createElement('style');
    style.textContent = CSS;

    var panel = document.createElement('div');
    panel.className = 'panel';
    panel.style.pointerEvents = 'auto';

    var head = document.createElement('div');
    head.className = 'head';
    var title = document.createElement('span');
    title.className = 'title';
    title.textContent = 'Queue';
    var count = document.createElement('span');
    count.className = 'count';
    count.textContent = '0';
    var status = document.createElement('span');
    status.className = 'status';
    var toggle = button('', 'toggle', 'Collapse');
    toggle.textContent = '▾';
    head.append(title, count, status, toggle);

    var body = document.createElement('div');
    body.className = 'body';
    var list = document.createElement('ol');
    var empty = document.createElement('div');
    empty.className = 'empty';
    empty.textContent = 'Nothing queued. Press Enter and the message waits here until the reply finishes.';
    var reason = document.createElement('div');
    reason.className = 'reason';
    reason.hidden = true;
    var reasonText = document.createElement('span');
    reasonText.setAttribute('aria-live', 'polite');
    var debugButton = button('Copy debug info', 'copy-debug');
    debugButton.setAttribute('aria-live', 'polite');
    reason.append(reasonText, debugButton);
    var debug = document.createElement('textarea');
    debug.className = 'debug';
    debug.hidden = true;
    debug.readOnly = true;
    debug.spellcheck = false;
    var dismiss = button('✕', 'dismiss-warning', 'Hide this message');
    dismiss.className = 'x';
    reason.append(dismiss);

    var foot = document.createElement('div');
    foot.className = 'foot';
    var pauseButton = button('Pause', 'pause', 'Pause the queue');
    // Queue a message by hand: the escape hatch when a redesign makes typing
    // into the composer unreliable.
    var addInput = document.createElement('input');
    addInput.type = 'text';
    addInput.className = 'add';
    addInput.placeholder = 'Add message…';
    addInput.setAttribute('aria-label', 'Add message');
    addInput.setAttribute('data-add', '');
    foot.append(pauseButton, addInput);
    body.append(list, empty, reason, debug);

    panel.append(head, body, foot);

    var chip = document.createElement('button');
    chip.className = 'chip';
    chip.type = 'button';
    chip.setAttribute('data-action', 'open');
    chip.title = 'ChatGPT Queue — click to open';
    var chipDot = document.createElement('span');
    chipDot.className = 'dot';
    var chipLabel = document.createElement('span');
    chipLabel.textContent = 'Queue';
    var chipCount = document.createElement('span');
    chipCount.className = 'n';
    chipCount.hidden = true;
    chip.append(chipDot, chipLabel, chipCount);

    shadow.append(style, panel, chip);

    els = {
      panel: panel, head: head, count: count, status: status, toggle: toggle,
      body: body, list: list, empty: empty, reason: reason, reasonText: reasonText,
      debugButton: debugButton, debug: debug, pauseButton: pauseButton,
      addInput: addInput, dismiss: dismiss,
      chip: chip, chipLabel: chipLabel, chipCount: chipCount
    };

    // The queue may take focus from an empty box only once it has been idle.
    ['focus', 'pointerdown', 'keydown', 'input'].forEach(function (type) {
      addInput.addEventListener(type, function () {
        addInput.setAttribute('data-add-at', String(Date.now()));
        if (type === 'input') addEditedAt = Date.now();
      });
    });
    addInput.addEventListener('keydown', function (event) {
      // Enter that only confirms an IME candidate is not a submit.
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key !== 'Enter' || event.ctrlKey || event.metaKey || event.altKey ||
          event.shiftKey) return;
      event.preventDefault();
      event.stopPropagation();
      var text = addInput.value;
      addInput.value = '';
      if (text.trim()) onAction('add', { text: text });
    });

    shadow.addEventListener('click', onClick);
    if (typeof ResizeObserver === 'function') {
      // Keep the panel above the composer when the layout reflows.
      try {
        if (panelObserver) panelObserver.disconnect();
        panelObserver = new ResizeObserver(function () { place(lastAnchor); });
        panelObserver.observe(panel);
      } catch (error) { /* Not fatal. */ }
    }
  }

  function button(label, action, title) {
    var el = document.createElement('button');
    el.type = 'button';
    el.textContent = label;
    el.setAttribute('data-action', action);
    if (title) el.title = title;
    if (title || label) el.setAttribute('aria-label', title || label);
    return el;
  }

  function onClick(event) {
    var target = event.target.closest('[data-action]');
    if (!target) return;
    var action = target.getAttribute('data-action');
    var row = target.closest('.item');
    var id = row ? row.getAttribute('data-id') : null;
    event.preventDefault();
    event.stopPropagation();

    if (action === 'edit') {
      // Through the engine, so its stale-action guard runs before the
      // editor opens over a chat the row no longer belongs to.
      onAction('edit-open', { id: id });
      return;
    }
    if (action === 'save') {
      var area = row.querySelector('textarea');
      var value = area ? area.value : '';
      editingId = null;
      onAction('edit', { id: id, text: value });
      return;
    }
    if (action === 'cancel') {
      editingId = null;
      render(lastView);
      return;
    }
    if (action === 'copy-debug') {
      copyFromPanel(els.debugButton);
      return;
    }
    onAction(action, { id: id });
  }

  function copyFromPanel(source) {
    var button = source || els.debugButton;
    var label = button.getAttribute('aria-label') || button.textContent || 'Copy';
    var text = els.debug.value || '';
    var done = function (ok) {
      button.textContent = ok ? 'Copied ✓' : 'Copy failed — select the text below';
      // A late clipboard answer must not unhide a report a chat switch
      // has since cleared.
      if (els.debug.value === text) els.debug.hidden = false;
      if (copyTimer) clearTimeout(copyTimer);
      copyTimer = setTimeout(function () {
        copyTimer = null;
        button.textContent = label;
      }, 2500);
    };
    if (text && navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () { done(true); }, function () { fallbackCopy(text, done); });
    } else {
      fallbackCopy(text, done);
    }
  }

  function fallbackCopy(text, done) {
    try {
      var area = document.createElement('textarea');
      area.value = text;
      area.style.cssText = 'position:fixed;opacity:0;top:0;left:0';
      document.body.appendChild(area);
      area.select();
      var ok = document.execCommand('copy');
      area.remove();
      done(!!ok);
      if (els.debugButton) els.debugButton.focus();
    } catch (error) {
      done(false);
    }
  }

  function sentRow(entry) {
    var row = document.createElement('li');
    row.className = 'item sent';
    var tick = document.createElement('span');
    tick.className = 'tick';
    tick.textContent = '✓';
    var text = document.createElement('span');
    text.className = 'text';
    text.textContent = entry.text;
    text.title = 'Click to expand';
    text.tabIndex = 0;
    text.setAttribute('role', 'button');
    text.setAttribute('aria-expanded', 'false');
    var toggleSent = function () {
      var open = row.classList.toggle('open');
      text.setAttribute('aria-expanded', open ? 'true' : 'false');
      text.title = open ? 'Click to collapse' : 'Click to expand';
    };
    text.addEventListener('click', function (event) {
      event.stopPropagation();
      toggleSent();
    });
    text.addEventListener('keydown', function (event) {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault();
      event.stopPropagation();
      toggleSent();
    });
    row.append(tick, text);
    return row;
  }

  function itemRow(item, index, total, sending, belowBusy, aboveBusy) {
    var row = document.createElement('li');
    row.className = 'item' + (item.status === 'unconfirmed' ? ' unconfirmed' : '') +
      (item.status === 'sending' || item.draft ? ' sending' : '');
    row.setAttribute('data-id', item.id);
    if (openRows.has(item.id)) row.classList.add('open');

    var idx = document.createElement('span');
    idx.className = 'idx';
    idx.textContent = String(index + 1);

    if (editingId === item.id) {
      var editor = document.createElement('div');
      editor.className = 'editor';
      var area = document.createElement('textarea');
      area.value = item.text;
      area.rows = Math.min(8, Math.max(2, item.text.split('\n').length));
      area.setAttribute('aria-label', 'Edit queued message');
      var controls = document.createElement('div');
      controls.className = 'row';
      var save = button('Save', 'save');
      save.className = 'primary';
      // The engine would drop this save: keep the text where it can be copied.
      save.disabled = item.status === 'sending';
      var cancel = button('Cancel', 'cancel');
      controls.append(save, cancel);
      editor.append(area, controls);
      if (save.disabled) {
        var note = document.createElement('div');
        note.className = 'note';
        note.textContent = 'This message is being sent, so the edit cannot be saved.';
        editor.append(note);
      }
      row.append(idx, editor);
      return row;
    }

    var text = document.createElement('span');
    text.className = 'text';
    text.textContent = item.text;
    text.title = item.draft ? 'Waiting in the message box' : 'Click to expand';
    text.tabIndex = 0;
    text.setAttribute('role', 'button');
    text.setAttribute('aria-expanded', openRows.has(item.id) ? 'true' : 'false');
    var toggleRow = function () {
      var open = row.classList.toggle('open');
      if (open) openRows.add(item.id);
      else openRows.delete(item.id);
      text.setAttribute('aria-expanded', open ? 'true' : 'false');
      if (!item.draft) text.title = open ? 'Click to collapse' : 'Click to expand';
    };
    text.addEventListener('click', function (event) {
      event.stopPropagation();
      toggleRow();
    });
    text.addEventListener('keydown', function (event) {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault();
      event.stopPropagation();
      toggleRow();
    });

    var actions = document.createElement('span');
    actions.className = 'actions';
    var up = button('▲', 'up', 'Move earlier');
    up.disabled = index === 0 || sending || belowBusy || !!(lastView && lastView.loading);
    var down = button('▼', 'down', 'Move later');
    down.disabled = index === total - 1 || sending || aboveBusy || !!(lastView && lastView.loading);
    var edit = button('✎', 'edit', 'Edit');
    // A waiting draft is edited where it is.
    edit.disabled = sending || !!item.draft;
    var del = button('✕', 'delete', item.draft ? 'Do not send automatically' : 'Delete');
    del.disabled = item.status === 'sending';
    actions.append(up, down, edit, del);

    row.append(idx, text, actions);
    return row;
  }

  /* Ticks render about once a second. The list is rebuilt only when what it
   * shows changes, and an open editor keeps its text, caret and focus. */
  function renderList(items, sent) {
    if (editingId && !items.some(function (item) { return item.id === editingId; })) editingId = null;
    var key = JSON.stringify([editingId, items, sent, !!(lastView && lastView.loading)]);
    if (key === listKey) return;
    listKey = key;

    var old = els.list.querySelector('textarea');
    var draft = old && old.closest('.item').getAttribute('data-id') === editingId ? {
      value: old.value, start: old.selectionStart, end: old.selectionEnd, focused: shadow.activeElement === old
    } : null;

    // Rebuilding must not cost the keyboard its place or move the scroll.
    var active = shadow.activeElement;
    var heldRow = active && active.closest('.item');
    var onRow = heldRow === active; // parked there by an earlier rebuild
    var onText = !!heldRow && active.classList && active.classList.contains('text');
    var heldId = heldRow ? heldRow.getAttribute('data-id') : null;
    var held = heldRow && (onRow || onText || active.tagName === 'BUTTON')
      ? '.item[data-id="' + heldId + '"]' +
        (onRow ? '' : onText ? ' .text' : ' [data-action="' + active.getAttribute('data-action') + '"]')
      : '';
    var scroll = els.body.scrollTop;

    var liveIds = Object.create(null);
    items.forEach(function (item) { liveIds[item.id] = true; });
    openRows.forEach(function (id) { if (!liveIds[id]) openRows.delete(id); });
    els.list.replaceChildren();
    items.forEach(function (item, index) {
      var belowBusy = index > 0 && items[index - 1].status !== 'pending';
      var aboveBusy = index < items.length - 1 && items[index + 1].status !== 'pending';
      els.list.appendChild(itemRow(item, index, items.length, item.status !== 'pending',
        belowBusy, aboveBusy));
    });
    sent.forEach(function (entry) { els.list.appendChild(sentRow(entry)); });

    els.body.scrollTop = scroll;
    var again = held && els.list.querySelector(held);
    if (held && !again) {
      // The focused control is gone (Save/Cancel, a deleted row): park on
      // the same row when it remains, else the first remaining row.
      again = (heldId && els.list.querySelector('.item[data-id="' + heldId + '"]')) ||
        els.list.querySelector('.item');
      if (again) again.tabIndex = -1;
      else again = els.toggle; // last row deleted: never drop focus to the page
    }
    if (again && (onRow || again.disabled)) {
      // It cannot hold focus: park on the row, never on a different action.
      again = again.closest('.item');
      again.tabIndex = -1;
    }
    if (again) again.focus({ preventScroll: true });

    var area = els.list.querySelector('textarea');
    if (!area) return;
    if (draft) {
      area.value = draft.value;
      area.setSelectionRange(draft.start, draft.end);
      if (draft.focused) area.focus();
    } else {
      area.focus();
      area.setSelectionRange(area.value.length, area.value.length);
    }
  }

  function render(view) {
    if (!view) return;
    if (!host) build();
    // The page can drop our element: put it back, the queue is still running.
    else if (!host.isConnected) document.documentElement.appendChild(host);
    lastView = view;
    // Add text typed in one chat must not be queued into the next. The
    // engine's epoch bumps on genuine chat changes only: promotion (a new
    // chat getting its id) is the same chat, so Add text and an open
    // editor survive it, while navigation out of a provisional scope —
    // which looks identical in the scope key — clears them.
    if (lastAddEpoch !== null && view.addEpoch !== lastAddEpoch) {
      // Only what was typed/opened before the switch belongs to the old
      // chat; text typed after it, before this render, is this chat's.
      if (els.addInput && addEditedAt < (view.addEpochAt || 0)) els.addInput.value = '';
      if (editingAt < (view.addEpochAt || 0)) editingId = null;
    }
    lastAddEpoch = view.addEpoch;
    var items = view.items || [];
    var status = [view.reasonText, view.warning].filter(Boolean).join(' ');
    // The engine decides between the chip and the panel; the panel only obeys.
    var collapsed = view.chipOnly === true;
    var light = pageTheme() === 'light';

    host.style.display = 'block';
    var focusInside = shadow.activeElement;
    els.chip.hidden = !collapsed;
    els.panel.hidden = collapsed;
    if (wasCollapsed !== null && wasCollapsed !== collapsed) {
      if (collapsed && focusInside && focusInside !== els.chip) els.chip.focus();
      else if (!collapsed && focusInside === els.chip) els.toggle.focus();
    }
    wasCollapsed = collapsed;
    els.chip.classList.toggle('light', light);
    var alert = view.paused || view.passive || !!view.warning || !!view.reasonText || !!view.stuckText;
    els.chip.classList.toggle('alert', alert);
    els.chip.classList.toggle('live', !alert);
    els.chipCount.textContent = String(items.length);
    els.chipCount.hidden = items.length === 0;
    els.chipLabel.textContent = view.paused ? 'Queue paused' : 'Queue';
    els.chip.setAttribute('aria-label', els.chipLabel.textContent +
      (items.length ? ', ' + items.length + ' queued' : '') +
      (view.passive ? ', another tab is sending' : ''));
    if (collapsed) {
      var parts = [view.warning, view.reasonText, view.stuckText,
        view.passive ? view.statusText : ''].filter(Boolean);
      els.chip.title = parts.filter(function (part, index) {
        return parts.indexOf(part) === index;
      }).join(' ') || 'ChatGPT Queue — click to open';
      place(view.anchor);
      return;
    }

    els.count.textContent = String(items.length);
    els.status.textContent = view.statusText || '';
    els.status.title = view.statusText || '';
    els.status.classList.toggle('warn', !!view.warn);

    els.panel.classList.toggle('light', light);
    els.body.hidden = false;

    var sent = view.sent || [];
    renderList(items, sent);
    els.empty.hidden = items.length > 0 || sent.length > 0;

    var hasReason = !!status;
    els.reason.hidden = !hasReason;
    // Reassigning the same text would re-announce it in the live region.
    if (hasReason && els.reasonText.textContent !== status) els.reasonText.textContent = status;
    if (!hasReason) els.reasonText.textContent = ''; // re-announce a recurrence
    els.debugButton.hidden = !(view.debuggable || view.warning);
    els.dismiss.hidden = !view.warningDismissible;
    // Reassigning the same text would drop the user's selection.
    if (view.debug && els.debug.value !== view.debug) els.debug.value = view.debug;
    if (!view.debug) els.debug.hidden = true;

    els.pauseButton.hidden = !items.length;
    // A focused control that just hid must not drop focus to the page.
    var focused = shadow.activeElement;
    if (focused && focused.closest && focused.closest('[hidden]')) els.toggle.focus();
    els.pauseButton.textContent = view.paused ? 'Resume' : 'Pause';
    els.pauseButton.title = view.paused ? 'Start sending again' : 'Hold the queue';
    els.pauseButton.setAttribute('aria-label', view.paused ? 'Resume the queue' : 'Pause the queue');
    els.pauseButton.setAttribute('data-action', view.paused ? 'resume' : 'pause');
    els.pauseButton.className = view.paused ? 'primary' : '';

    place(view.anchor);
  }

  /* anchor = { left, top, width, height } of the composer, in viewport
   * coordinates. Neither the chip nor the panel may lie over it. */
  function place(anchor) {
    if (!host) return;
    lastAnchor = anchor;
    var margin = 8;
    var width = 360;
    var left = 0;
    var bottom = 16;
    var top = null; // set when the panel hangs under the composer
    var least = 96; // header, footer and a row
    var floor = 32; // the header alone, which can still fold the panel away
    var maxHeight = Math.min(window.innerHeight * 0.5, 420);
    var chipRight = 14;
    var chipBottom = 14;

    if (anchor && anchor.width > 0) {
      width = Math.max(0, Math.min(Math.max(260, Math.min(980, anchor.width)), window.innerWidth - margin * 2));
      left = Math.max(margin, Math.min(anchor.left, window.innerWidth - width - margin));
      var above = anchor.top - margin * 2; // space over the composer
      var under = window.innerHeight - anchor.top - anchor.height - margin * 2;
      if (above < least && under > Math.max(above, floor)) {
        top = Math.max(margin, anchor.top + anchor.height + margin);
        maxHeight = Math.min(maxHeight, under);
      } else {
        // In less room the panel scrolls. With next to none it covers the top
        // of the composer, not its buttons. A composer below the fold must not
        // push it off screen.
        maxHeight = Math.max(floor, Math.min(maxHeight, above));
        bottom = Math.max(margin, Math.min(window.innerHeight - anchor.top + margin,
          window.innerHeight - maxHeight - margin));
      }

      // The chip sits just over the composer, right edges aligned.
      var chipWidth = els.chip.offsetWidth || 90;
      var chipHeight = els.chip.offsetHeight || 26;
      var highest = Math.max(margin, window.innerHeight - chipHeight - margin);
      chipRight = Math.max(margin, Math.min(window.innerWidth - anchor.left - anchor.width,
        window.innerWidth - chipWidth - margin));
      chipBottom = window.innerHeight - anchor.top + margin;
      if (chipBottom > highest) {
        // No room over it: under it, else the top edge.
        var room = window.innerHeight - anchor.top - anchor.height;
        chipBottom = room >= chipHeight + margin * 2 ? room - chipHeight - margin : highest;
      }
      chipBottom = Math.max(margin, Math.min(highest, chipBottom));
    } else {
      // No composer: both live in the bottom-right corner.
      width = Math.max(0, Math.min(width, window.innerWidth - margin * 2));
      left = Math.max(margin, window.innerWidth - width - 16);
    }
    // The floor must not push the header (and its fold toggle) off-screen.
    maxHeight = Math.min(maxHeight, Math.max(0, window.innerHeight - margin * 2));
    host.style.width = width + 'px';
    host.style.left = left + 'px';
    host.style.right = 'auto';
    host.style.top = top === null ? 'auto' : top + 'px';
    host.style.bottom = top === null ? bottom + 'px' : 'auto';
    els.panel.style.maxHeight = maxHeight + 'px';
    els.chip.style.right = chipRight + 'px';
    els.chip.style.bottom = chipBottom + 'px';
  }

  function flashDebug(text) {
    if (!els.debug) return;
    els.debug.value = text;
    els.debug.hidden = false;
  }

  function init(handler) {
    onAction = handler;
    build();
  }

  return {
    init: init,
    render: render,
    place: place,
    flashDebug: flashDebug,
    openEditor: function (id) {
      editingId = id;
      editingAt = Date.now();
      render(lastView);
    },
    host: function () { return host; },
    /* The engine holds the head of the queue while it is being edited. */
    editing: function () { return editingId; }
  };
})();
