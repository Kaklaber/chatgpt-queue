/* DOM access for chatgpt.com. Nothing here selects by generated class name or
 * translated label; every query goes through FQ_SELECTORS. */
var FQ_DOM = (function () {
  'use strict';

  var U = FQ_UTIL;
  var S = FQ_SELECTORS;
  var X = FQ_STRUCTURE;

  /* The transcript text is recomputed at most once per mutation burst: the
   * observer and the engine both call invalidate() before reading. */
  var transcriptCache = { text: null, root: null };

  function invalidate() {
    transcriptCache.text = null;
  }

  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    var node = el;
    while (node && node.nodeType === 1) {
      if (node.hidden) return false;
      if (node.getAttribute('aria-hidden') === 'true') return false;
      var view = node.ownerDocument && node.ownerDocument.defaultView;
      var style = view && view.getComputedStyle(node);
      if (style && (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse' ||
          style.opacity === '0')) {
        return false;
      }
      node = node.parentElement;
    }
    var rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function isDisabled(el) {
    if (!el) return true;
    if (el.disabled === true) return true;
    var flag = el.getAttribute('aria-disabled');
    // Only an explicit aria-disabled="true" counts; an empty attribute does not.
    return flag === 'true';
  }

  /* First visible match for one entry list, optionally one that passes `test`. */
  function first(root, entries, test) {
    var scope = root || document;
    for (var i = 0; i < entries.length; i += 1) {
      var nodes;
      try {
        nodes = scope.querySelectorAll(entries[i].selector);
      } catch (error) {
        continue;
      }
      for (var j = 0; j < nodes.length; j += 1) {
        if (isVisible(nodes[j]) && (!test || test(nodes[j]))) return nodes[j];
      }
    }
    return null;
  }

  /* Same, but the last visible match: the composer sits below the transcript,
   * so an earlier editable (a message being edited) must not stand in for it. */
  function last(root, entries, test) {
    for (var i = 0; i < entries.length; i += 1) {
      var nodes;
      try {
        nodes = (root || document).querySelectorAll(entries[i].selector);
      } catch (error) {
        continue;
      }
      for (var j = nodes.length - 1; j >= 0; j -= 1) {
        if (isVisible(nodes[j]) && (!test || test(nodes[j]))) return nodes[j];
      }
    }
    return null;
  }

  function allVisible(root, entries) {
    var scope = root || document;
    var found = [];
    for (var i = 0; i < entries.length; i += 1) {
      var nodes;
      try {
        nodes = scope.querySelectorAll(entries[i].selector);
      } catch (error) {
        continue;
      }
      for (var j = 0; j < nodes.length; j += 1) {
        if (isVisible(nodes[j])) found.push(nodes[j]);
      }
    }
    return found;
  }

  function anyVisible(root, entries) {
    return first(root, entries);
  }

  /* ---------------------------------------------------------------- composer */

  /* A send control named by a real marker, not a generic submit: an edit
   * form's Save button is type=submit too and vouches for nothing. */
  function strongSendIn(form) {
    if (!form) return false;
    return Array.prototype.some.call(form.querySelectorAll(X.anyButton), function (button) {
      try {
        // Stop replaces Send while generating: its presence vouches for
        // the composer form exactly when queueing matters most.
        if (isStopControl(button)) return isVisible(button);
        if (button.matches(X.neverSend)) return false;
      } catch (error) { return false; }
      // Identity, not pressability: a marked Send vouches even while
      // disabled (empty box, upload) or not yet revealed.
      return S.send.some(function (entry) {
        if (entry.selector === 'button[type="submit"]' ||
            entry.selector === 'form button[type="submit"]') return false;
        try { return button.matches(entry.selector); } catch (error) { return false; }
      });
    });
  }

  function composer() {
    // The box being typed in wins over a second mounted composer. A marked
    // composer counts outright; a structural form fallback counts only when
    // its form holds a marked send control, so a message being edited (its
    // form's Save is a generic submit) never stands in for the composer,
    // while a markerless composer in a redesign still wins over a later
    // edit field in DOM order.
    var active = document.activeElement;
    if (active && active.nodeType === 1 && isEditable(active) && !active.closest(X.dialog) &&
        isVisible(active) && S.composer.some(function (entry) {
          try {
            if (!active.matches(entry.selector)) return false;
          } catch (error) { return false; }
          return entry.selector.indexOf('form ') !== 0 ||
            strongSendIn(active.closest(X.form));
        })) return active;
    // A marker can sit on a wrapper: only something typeable is the composer.
    var typeable = function (el) { return isEditable(el) && !el.closest(X.dialog); };
    var marked = S.composer.filter(function (entry) {
      return entry.selector.indexOf('form ') !== 0;
    });
    var structural = S.composer.filter(function (entry) {
      return entry.selector.indexOf('form ') === 0;
    });
    var direct = last(document, marked, typeable) ||
      // A vouched structural composer beats a later edit field; unvouched
      // structural matches are only the fallback they always were.
      last(document, structural, function (el) {
        return typeable(el) && strongSendIn(el.closest(X.form));
      }) ||
      last(document, structural, typeable);
    if (direct) return direct;
    // Last resort: a text box next to a submit button, i.e. the composer even
    // if none of the known markers survived a redesign. Vouched forms first.
    var forms = document.querySelectorAll(X.form);
    for (var pass = 0; pass < 2; pass += 1) {
      for (var i = forms.length - 1; i >= 0; i -= 1) {
        if (pass === 0 && !strongSendIn(forms[i])) continue;
        var submit = forms[i].querySelector(X.submit);
        if (pass === 1 && (!submit || !isVisible(submit))) continue;
        var box = forms[i].querySelector(X.anyEditor);
        if (box && isVisible(box) && !box.closest(X.dialog)) return box;
      }
    }
    return null;
  }

  function container(editor) {
    if (!editor) return null;
    for (var i = 0; i < S.composerContainer.length; i += 1) {
      var node = editor.closest(S.composerContainer[i].selector);
      if (node && isVisible(node)) return node;
    }
    return editor.parentElement;
  }

  function isEditable(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') return true;
    return el.isContentEditable === true || el.getAttribute('contenteditable') === 'true';
  }

  /* Widgets and placeholders are not part of the message. */
  function messageBlocks(editor) {
    return Array.prototype.filter.call(editor.children, function (el) {
      return el.getAttribute('contenteditable') !== 'false' && el.getAttribute('aria-hidden') !== 'true';
    });
  }

  function hasLooseText(editor) {
    return Array.prototype.some.call(editor.childNodes, function (node) {
      return node.nodeType === 3 && node.nodeValue.trim();
    });
  }

  /* Nothing but widgets: an empty box, whatever text they show. */
  function decorationOnly(editor) {
    return !!editor && typeof editor.value !== 'string' && editor.children.length > 0 &&
      !messageBlocks(editor).length && !hasLooseText(editor);
  }

  /* Content that plain text cannot carry: queueing it would destroy it. */
  function hasAtoms(editor) {
    if (!editor || typeof editor.value === 'string') return false;
    // Nothing but decoration widgets is an empty box, not a rich draft.
    if (decorationOnly(editor)) return false;
    return Array.prototype.some.call(editor.querySelectorAll(X.atom), function (el) {
      for (var node = el; node && node !== editor; node = node.parentElement) {
        if (node.matches(X.decoration)) return false;
      }
      return !!el.textContent.trim() || el.matches('img') || !!el.querySelector('img, svg');
    });
  }

  /* The draft's words without its pills, which the sent message need not show. */
  function plainDraft(editor) {
    if (!hasAtoms(editor)) return readBest(editor);
    var bare = editor.cloneNode(true);
    Array.prototype.forEach.call(bare.querySelectorAll(X.atom), function (node) { node.remove(); });
    Array.prototype.forEach.call(bare.querySelectorAll(X.decoration), function (node) { node.remove(); });
    // Block-aware reading: raw textContent joins paragraphs with nothing.
    return readComposer(bare);
  }

  function readComposer(editor) {
    if (!editor) return '';
    if (typeof editor.value === 'string') return editor.value;
    if (decorationOnly(editor)) return '';
    var kids = messageBlocks(editor);
    var loose = hasLooseText(editor);
    // Reading only some of the content would truncate the draft.
    if (kids.length && !loose && kids.every(function (el) { return el.matches(X.blockTags); })) {
      return kids.map(function (block) {
        var text = typeof block.innerText === 'string' ? block.innerText : block.textContent;
        return text.replace(/\n+$/, '');
      }).join('\n').replace(/^\n+|\n+$/g, '');
    }
    var whole = typeof editor.innerText === 'string' ? editor.innerText : editor.textContent;
    return (whole || '').replace(/^\n+|\n+$/g, '');
  }

  function dispatchInput(editor, text) {
    var view = (editor.ownerDocument && editor.ownerDocument.defaultView) || window;
    var InputCtor = view.InputEvent || window.InputEvent;
    try {
      editor.dispatchEvent(new InputCtor('input', {
        bubbles: true,
        composed: true,
        inputType: text ? 'insertText' : 'deleteContentBackward',
        data: text || null
      }));
    } catch (error) {
      editor.dispatchEvent(new Event('input', { bubbles: true }));
    }
    editor.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function setNativeValue(field, text) {
    var proto = Object.getPrototypeOf(field);
    var setter = Object.getOwnPropertyDescriptor(proto, 'value') &&
      Object.getOwnPropertyDescriptor(proto, 'value').set;
    if (setter) setter.call(field, text);
    else field.value = text;
  }

  /* Writes text into the composer and returns what the composer now holds.
   * For contenteditable editors we go through the browser's editing pipeline
   * so ChatGPT's own editor state (ProseMirror) stays consistent; a plain
   * textContent assignment would leave its document model stale. */
  function writeComposer(editor, text) {
    if (!editor) return '';
    try {
      editor.focus({ preventScroll: true });
    } catch (error) {
      /* Focus is best effort. */
    }

    if (typeof editor.value === 'string') {
      setNativeValue(editor, text);
      dispatchInput(editor, text);
      return readComposer(editor);
    }

    var doc = editor.ownerDocument;
    var selection = doc.getSelection && doc.getSelection();
    if (selection) {
      selection.removeAllRanges();
      var range = doc.createRange();
      range.selectNodeContents(editor);
      selection.addRange(range);
    }
    var inserted = false;
    try {
      inserted = doc.execCommand('insertText', false, text);
    } catch (error) {
      inserted = false;
    }
    if (inserted && U.normalize(readComposer(editor)) === U.normalize(text)) {
      return readComposer(editor);
    }

    // Fallback: rebuild the editor block by block and announce the change.
    editor.replaceChildren();
    String(text).split('\n').forEach(function (line) {
      var paragraph = doc.createElement('p');
      if (line) paragraph.textContent = line;
      else paragraph.appendChild(doc.createElement('br'));
      editor.appendChild(paragraph);
    });
    dispatchInput(editor, text);
    return readComposer(editor);
  }

  function clearComposer(editor) {
    if (!editor) return '';
    if (typeof editor.value === 'string') return writeComposer(editor, '');
    // ChatGPT's editor (ProseMirror) keeps its own document model: a native
    // delete of the whole selection goes through it, a DOM rebuild does not.
    try {
      editor.focus({ preventScroll: true });
      var doc = editor.ownerDocument;
      var selection = doc.getSelection && doc.getSelection();
      if (selection) {
        selection.removeAllRanges();
        var range = doc.createRange();
        range.selectNodeContents(editor);
        selection.addRange(range);
      }
      if (doc.execCommand('delete') && !readBest(editor).trim()) return '';
    } catch (error) {
      /* Fall through to the generic writer. */
    }
    return writeComposer(editor, '');
  }

  /* Empty the composer no matter what it is, trying the browser's own editing
   * pipeline first and a hard rebuild last. Returns true when the box is empty
   * afterwards. A controlled editor (ProseMirror/React) can ignore plain
   * textContent writes, so each attempt is verified by re-reading the box. */
  function forceClear(editor) {
    if (!editor) return true;
    if (!readBest(editor).trim()) return true;
    if (typeof editor.value === 'string') {
      try { setNativeValue(editor, ''); } catch (error) { /* try below */ }
      dispatchInput(editor, '');
      return !readBest(editor).trim();
    }
    var doc = editor.ownerDocument;
    var view = (editor.ownerDocument && editor.ownerDocument.defaultView) || window;
    var attempts = [
      // 1. The browser editing pipeline: select all + delete.
      function () {
        try {
          editor.focus({ preventScroll: true });
          var sel = doc.getSelection && doc.getSelection();
          if (sel) {
            sel.removeAllRanges();
            var range = doc.createRange();
            range.selectNodeContents(editor);
            sel.addRange(range);
          }
          return doc.execCommand('delete');
        } catch (error) {
          return false;
        }
      },
      // 2. insertText with an empty payload (works on some controlled editors).
      function () {
        try {
          editor.focus({ preventScroll: true });
          return doc.execCommand('insertText', false, '');
        } catch (error) {
          return false;
        }
      },
      // 3. select all + Backspace key, as a real key press.
      function () {
        try {
          editor.focus({ preventScroll: true });
          var sel = doc.getSelection && doc.getSelection();
          if (sel) {
            sel.removeAllRanges();
            var range = doc.createRange();
            range.selectNodeContents(editor);
            sel.addRange(range);
          }
          var KeyEvent = view.KeyboardEvent || window.KeyboardEvent;
          ['keydown', 'keyup'].forEach(function (type) {
            try {
              editor.dispatchEvent(new KeyEvent(type, {
                key: 'Backspace', code: 'Backspace', keyCode: 8, which: 8,
                bubbles: true, cancelable: true, composed: true
              }));
            } catch (error) { /* ignore */ }
          });
          return true;
        } catch (error) {
          return false;
        }
      },
      // 4. Hard rebuild of the editor block by block.
      function () {
        try {
          editor.replaceChildren();
          var paragraph = doc.createElement('p');
          paragraph.appendChild(doc.createElement('br'));
          editor.appendChild(paragraph);
          dispatchInput(editor, '');
          return true;
        } catch (error) {
          return false;
        }
      }
    ];
    for (var i = 0; i < attempts.length; i += 1) {
      attempts[i]();
      if (!readBest(editor).trim()) return true;
    }
    // Last resort: clear whatever the reading can see, even if the editor's own
    // model still holds it. The next writeComposer will rebuild from scratch.
    try { editor.textContent = ''; } catch (error) { /* ignore */ }
    dispatchInput(editor, '');
    return !readBest(editor).trim();
  }

  function hasDraft(editor) {
    return U.normalize(readComposer(editor)).length > 0 || hasAtoms(editor);
  }

  /* One entry per attached thing found, so that another file, or a different
   * one, reads as a change. Empty when nothing is attached. */
  /* Send/attachment scope: the form, when there is one. A tight container
   * wrapper can exclude the send button and the attachment tray. */
  function scopeRegion(editor) {
    return (editor && editor.closest(X.form)) || container(editor) || document;
  }

  function attachmentKey(editor) {
    var region = scopeRegion(editor);
    var found = [];
    var files = region.querySelectorAll(X.fileInput);
    for (var i = 0; i < files.length; i += 1) {
      Array.prototype.forEach.call(files[i].files || [], function (file) {
        found.push(file.name + ':' + file.size);
      });
    }
    for (var j = 0; j < S.attachments.length; j += 1) {
      var nodes;
      try {
        nodes = region.querySelectorAll(S.attachments[j].selector);
      } catch (error) {
        continue;
      }
      for (var k = 0; k < nodes.length; k += 1) {
        var node = nodes[k];
        if (node.tagName === 'INPUT') continue;
        var testid = node.getAttribute('data-testid') || '';
        var remover = /remove|delete/i.test(testid);
        if (node.matches(X.anyButton)) {
          // The "attach" control is named like a control or is a bare icon; a
          // file chip that is a button shows a name or a thumbnail.
          var bare = !node.textContent.trim() && !node.querySelector('img');
          if (!remover && (bare || /add|upload|button|btn|trigger|menu|picker/i.test(testid))) continue;
        } else if (!remover && node.tagName !== 'IMG' && !node.children.length && !node.textContent.trim()) {
          continue; // an empty tray holds nothing
        }
        if (!isVisible(node)) continue;
        var images = node.tagName === 'IMG' ? [node] : node.querySelectorAll('img');
        // Upload progress is not an edit.
        found.push(node.tagName + ' ' + node.textContent.replace(/\d+(?:\.\d+)?\s*%/g, '') + ' ' +
          Array.prototype.map.call(images, function (image) { return image.getAttribute('src'); }).join(' '));
      }
    }
    return found.join('|');
  }

  function hasAttachments(editor) {
    return attachmentKey(editor) !== '';
  }

  /* Another editable field has focus: never pull the user out of it. */
  function foreignFocus(editor) {
    var active = document.activeElement;
    // Focus inside a shadow root (our panel included) reports only the host.
    while (active && active.shadowRoot && active.shadowRoot.activeElement) {
      active = active.shadowRoot.activeElement;
    }
    if (!active || active === document.body || active === editor) return false;
    if (editor && editor.contains(active)) return false;
    if (active.matches(X.nonTextInput)) return false;
    // A select or an open menu is in use too: focusing the composer to send
    // would close it under the user.
    if (active.tagName === 'SELECT') return true;
    var popup = active.getAttribute('aria-haspopup');
    if (popup && popup !== 'false' &&
        active.getAttribute('aria-expanded') === 'true') return true;
    // Focus inside an open menu/listbox is in use too, not only its trigger.
    if (active.closest && active.closest('[role="menu"], [role="listbox"], ' +
        '[role="menuitem"], [role="option"]')) return true;
    // Our empty "Add message" box keeps focus after use: that must not stall,
    // but one just clicked or typed in is about to be used.
    if (active.hasAttribute('data-add') && !active.value &&
        Date.now() - Number(active.getAttribute('data-add-at') || 0) > 3000) return false;
    return isEditable(active);
  }

  /* ------------------------------------------------------------ send / stop */

  function sendButton(editor) {
    var region = scopeRegion(editor);
    for (var i = 0; i < S.send.length; i += 1) {
      var nodes;
      try {
        nodes = region.querySelectorAll(S.send[i].selector);
      } catch (error) {
        continue;
      }
      for (var j = 0; j < nodes.length; j += 1) {
        var button = nodes[j];
        if (!isVisible(button) || isDisabled(button)) continue;
        // Never press something that is actually the Stop control.
        if (button.matches(X.neverSend) || isStopControl(button)) continue;
        return button;
      }
    }
    // Fallback: only the last button of the composer, and only if it really
    // looks like a send control (the composer can hold other buttons, e.g. an
    // attachment or voice control).
    var last = lastButton(editor);
    if (last && isSendControl(last, editor)) return last;
    return null;
  }

  /* Is this icon the one on display? Icons are aria-hidden by design, so only
   * CSS and [hidden] count, up to the button that holds it. */
  function painted(node, control) {
    for (var el = node; el && el !== control && el.nodeType === 1; el = el.parentElement) {
      if (el.hasAttribute('hidden')) return false;
      var style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse' ||
          style.opacity === '0') return false;
      if (style.scale === '0' || /^matrix\(0, 0, 0, 0,/.test(style.transform)) return false;
    }
    return true;
  }

  function isStopControl(button) {
    if (!button || button.nodeType !== 1) return false;
    for (var i = 0; i < S.stop.length; i += 1) {
      try {
        if (button.matches(S.stop[i].selector)) return true;
        var inside = button.querySelectorAll(S.stop[i].selector);
        for (var j = 0; j < inside.length; j += 1) if (painted(inside[j], button)) return true;
      } catch (error) {
        /* Selector unsupported: try the next one. */
      }
    }
    return false;
  }

  /* A send control named by an attribute or icon class, not guessed by position. */
  function isMarkedSend(button) {
    if (!button) return false;
    return S.send.concat([{ selector: X.sendish }]).some(function (entry) {
      try { return button.matches(entry.selector); } catch (error) { return false; }
    });
  }

  /* Which icon a button shows, to tell Send from Stop on the same element.
   * Only the shapes: classes and state attributes change on the same icon. */
  function iconOf(button) {
    if (!button) return '';
    var all = button.querySelectorAll(X.iconShapes);
    if (!all.length) return (button.textContent || '').trim();
    // Send and Stop may both be mounted, one of them hidden by CSS.
    var shown = Array.prototype.filter.call(all, function (shape) { return painted(shape, button); });
    var shapes = shown.length ? shown : all;
    var names = ['href', 'xlink:href', 'd', 'points', 'x', 'y', 'width', 'height', 'cx', 'cy', 'r', 'src'];
    return Array.prototype.map.call(shapes, function (shape) {
      return shape.tagName + ':' + names.map(function (name) { return shape.getAttribute(name) || ''; }).join(',');
    }).join(';');
  }

  /* The last usable button inside the composer. Chatgpt's send control has no
   * id, no test id and no type=submit on the signed-in page; it is simply the
   * last button of the composer form. */
  function lastButton(editor) {
    var region = scopeRegion(editor);
    var buttons = [];
    try {
      buttons = region.querySelectorAll(X.anyButton);
    } catch (error) {
      return null;
    }
    for (var i = buttons.length - 1; i >= 0; i -= 1) {
      var button = buttons[i];
      if (!isVisible(button) || isDisabled(button)) continue;
      try {
        if (button.matches(X.neverSend) || isStopControl(button)) continue;
      } catch (error) {
        /* Keep going. */
      }
      // A control that is only an icon wrapper still counts.
      if (button.tagName === 'BUTTON' || button.getAttribute('role') === 'button') return button;
    }
    return null;
  }

  /* Press Enter in the composer: the way the page itself submits, and the only
   * approach that does not depend on finding the send control. */
  function pressEnter(editor) {
    if (!editor) return false;
    var view = (editor.ownerDocument && editor.ownerDocument.defaultView) || window;
    var KeyEvent = view.KeyboardEvent || window.KeyboardEvent;
    var made = false;
    ['keydown', 'keypress', 'keyup'].forEach(function (type) {
      try {
        var event = new KeyEvent(type, {
          key: 'Enter', code: 'Enter', keyCode: 13, which: 13,
          bubbles: true, cancelable: true, composed: true
        });
        // keyCode/which are read-only on the constructor in some engines.
        try {
          Object.defineProperty(event, 'keyCode', { value: 13 });
          Object.defineProperty(event, 'which', { value: 13 });
        } catch (error) { /* Already set. */ }
        editor.dispatchEvent(event);
        if (type === 'keydown') made = true;
      } catch (error) {
        /* Try the next one. */
      }
    });
    return made;
  }

  /* Stop selectors can name an icon, and icons are usually aria-hidden: judge
   * the visibility of the button around the match. */
  /* Generation markers count only in the conversation or the composer:
   * a Stop button elsewhere on the page is not this chat answering. */
  function generationRoots() {
    var roots = [transcriptRoot()];
    var editor = composer();
    var region = editor && scopeRegion(editor);
    if (region && region !== document && roots.indexOf(region) < 0) roots.push(region);
    return roots;
  }

  function stopVisible() {
    var roots = generationRoots();
    for (var i = 0; i < S.stop.length; i += 1) {
      for (var r = 0; r < roots.length; r += 1) {
        var nodes;
        try {
          nodes = roots[r].querySelectorAll(S.stop[i].selector);
        } catch (error) {
          continue;
        }
        for (var j = 0; j < nodes.length; j += 1) {
          var control = nodes[j].closest(X.anyButton) || nodes[j];
          if (isVisible(control) && painted(nodes[j], control)) return control;
        }
      }
    }
    return null;
  }

  function streamingVisible() {
    var markers = allVisible(document, S.streaming);
    if (!markers.length) return null;
    var roots = generationRoots();
    for (var i = 0; i < markers.length; i += 1) {
      if (roots.some(function (root) { return root.contains(markers[i]); })) return markers[i];
    }
    return null;
  }

  function generating() {
    var stop = stopVisible();
    if (stop) return { active: true, why: 'stop' };
    var stream = streamingVisible();
    if (stream) return { active: true, why: 'streaming' };
    return { active: false, why: '' };
  }

  /* --------------------------------------------------------------- transcript */

  function transcriptRoot() {
    var visible = [];
    for (var i = 0; i < S.transcript.length; i += 1) {
      var nodes;
      try {
        nodes = document.querySelectorAll(S.transcript[i].selector);
      } catch (error) {
        continue;
      }
      for (var j = 0; j < nodes.length; j += 1) {
        if (isVisible(nodes[j]) && visible.indexOf(nodes[j]) < 0) visible.push(nodes[j]);
      }
    }
    if (!visible.length) return document.body;
    // Hidden SSR shells and duplicate <main> elements exist in the 2026 UI:
    // the real conversation holds the composer, else the most turns. Among
    // roots containing the composer the innermost with turns wins: the
    // outermost would pull page chrome into the transcript.
    var editor = composer();
    var pool = editor ? visible.filter(function (node) { return node.contains(editor); }) : [];
    var turnsOf = function (node) {
      return node.querySelectorAll(
        '[data-message-author-role], [data-testid^="conversation-turn-"]').length;
    };
    if (pool.length) {
      var withTurns = pool.filter(function (node) { return turnsOf(node) > 0; });
      var from = withTurns.length ? withTurns : pool;
      return from.filter(function (node) {
        return !from.some(function (other) { return other !== node && node.contains(other); });
      })[0] || from[0];
    }
    var best = null;
    var bestTurns = -1;
    visible.forEach(function (node) {
      var turns = turnsOf(node);
      // Tie: the innermost, never its ancestor.
      if (turns > bestTurns || (turns === bestTurns && best && best.contains(node))) {
        best = node;
        bestTurns = turns;
      }
    });
    return best;
  }

  /* Turn nodes inside the real transcript root; document-wide only as a
   * fallback, so a hidden SSR shell cannot inflate or deflate counts. */
  function turnNodes(entries) {
    var root = transcriptRoot();
    // Every entry inside the root first: falling back per-entry let a hidden
    // shell's turns win over the real root's differently-marked turns.
    for (var i = 0; i < entries.length; i += 1) {
      var nodes;
      try {
        nodes = root.querySelectorAll(entries[i].selector);
      } catch (error) {
        continue;
      }
      if (nodes.length) return nodes;
    }
    if (root !== document.body) {
      for (var j = 0; j < entries.length; j += 1) {
        var found;
        try {
          found = document.querySelectorAll(entries[j].selector);
        } catch (error) {
          continue;
        }
        var shown = Array.prototype.filter.call(found, isVisible);
        if (shown.length) return shown;
      }
    }
    return [];
  }

  /* Text of the conversation without the composer, our panel or the chrome.
   * Textarea values are not text nodes, and contenteditable drafts are skipped
   * through the `form`/composer exclusion, so a draft can never look delivered. */
  function transcriptText() {
    var root = transcriptRoot();
    if (!root) return '';
    // A cache from a different root is not comparable with counts from this one.
    if (transcriptCache.text !== null && transcriptCache.root === root) return transcriptCache.text;

    var text = textOf(root, notTranscript(root));
    transcriptCache.text = text;
    transcriptCache.root = root;
    return text;
  }

  /* The composer and our own panel. */
  function notTranscript(root) {
    var skip = [];
    var editor = composer();
    var region = editor && container(editor);
    // A container that is (or holds) the transcript root must not skip
    // the whole conversation: skip only the editor itself then.
    if (region && root && (region === root || region.contains(root))) region = editor;
    if (region) skip.push(region);
    var own = document.getElementById('fq-root');
    if (own) skip.push(own);
    return skip;
  }

  function textOf(root, skip) {
    // NFC like the needle: a message rendered decomposed must still count.
    return partsOf(root, skip).join(' ').normalize('NFC').replace(/\s+/g, ' ').trim();
  }

  /* The text that opens the conversation, piece by piece as the page holds it. */
  function openingParts() {
    var turns = userTurns();
    // A button's label is not something the user said.
    var ignore = FQ_TRANSCRIPT_SKIP + ', ' + X.anyButton;
    return turns.length ? partsOf(turns[0], [], ignore)
      : partsOf(transcriptRoot(), notTranscript(transcriptRoot()), ignore);
  }

  function partsOf(root, skip, ignore) {
    var doc = root.ownerDocument || document;
    var walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
    var parts = [];
    var node = walker.nextNode();
    while (node) {
      var parent = node.parentElement;
      var blocked = !parent || !node.nodeValue || !!parent.closest(ignore || FQ_TRANSCRIPT_SKIP);
      for (var i = 0; !blocked && i < skip.length; i += 1) blocked = skip[i].contains(node);
      if (!blocked) parts.push(node.nodeValue);
      node = walker.nextNode();
    }
    return parts;
  }

  /* Copies of `text` in the user's own messages, or -1 on a page that does not
   * mark them: a reply quoting the message must not count as delivery. */
  function countInUserTurns(text) {
    var turns = userTurns();
    if (!turns.length) return -1;
    var needle = U.flatten(text);
    // A turn's action-button labels are not something the user said.
    var ignore = FQ_TRANSCRIPT_SKIP + ', ' + X.anyButton;
    return turns.reduce(function (sum, turn) {
      return sum + U.occurrences(partsOf(turn, [], ignore).join(' ')
        .normalize('NFC').replace(/\s+/g, ' ').trim(), needle);
    }, 0);
  }

  /* Assistant messages with something in them; 0 where they are not marked. */
  function answerCount() {
    var nodes = turnNodes(S.assistantTurn);
    var ignore = FQ_TRANSCRIPT_SKIP + ', ' + X.anyButton;
    return Array.prototype.filter.call(nodes, function (node) {
      return partsOf(node, [], ignore).join(' ').trim();
    }).length;
  }

  function transcriptLength() {
    return transcriptText().length;
  }

  function userTurns() {
    return Array.prototype.slice.call(turnNodes(S.userTurn));
  }

  function userTurnTexts() {
    return userTurns().map(function (turn) { return textOf(turn, []); });
  }

  function lastAssistantTurn() {
    var found = null;
    var nodes = turnNodes(S.assistantTurn);
    for (var j = 0; j < nodes.length; j += 1) {
      if (isVisible(nodes[j])) found = nodes[j];
    }
    return found;
  }

  /* How many times `text` appears in the conversation. A queued message is only
   * considered delivered when this number grows after pressing send. */
  function countInTranscript(text) {
    var needle = U.flatten(text);
    if (!needle) return 0;
    return U.occurrences(transcriptText(), needle);
  }

  /* -------------------------------------------------------------- page state */

  function blockingDialog() {
    var dialog = anyVisible(document, S.blockingDialog);
    if (!dialog) return null;
    // Our own panel lives in a shadow root and is never a dialog.
    return dialog;
  }

  function errorMarks() {
    return allVisible(transcriptRoot(), S.error);
  }

  function noticeKey(node) {
    return (node.textContent || '').replace(/\d+/g, ''); // countdowns are not news
  }

  function unseen(list, seen) {
    // A reused node with new wording is a new notice.
    return list.some(function (node) { return !seen || seen.get(node) !== noticeKey(node); });
  }

  function errorVisible(seen) {
    return unseen(errorMarks(), seen);
  }

  /* Where a usage-limit notice would appear: the conversation area and the
   * composer, but never the page chrome. Checking the whole document would
   * match a persistent usage/plan widget in the sidebar or header, which would
   * pause the queue the instant a message is queued and nothing would send. */
  function limitRegion() {
    var root = transcriptRoot();
    var comp = composer();
    if (comp) {
      var region = container(comp);
      if (region && root && !root.contains(region)) {
        // The composer is outside the transcript root: check both.
        return { roots: [root, region] };
      }
    }
    return { roots: [root] };
  }

  function limitMarks() {
    var region = limitRegion();
    var found = [];
    for (var i = 0; i < region.roots.length; i += 1) {
      found = found.concat(allVisible(region.roots[i], S.limit));
    }
    return found;
  }

  function limitVisible(seen) {
    return unseen(limitMarks(), seen);
  }

  function conversationId(href) {
    var url;
    try {
      url = new URL(href || location.href);
    } catch (error) {
      return null;
    }
    var candidates = [url.pathname, url.hash.replace(/^#/, ''), url.search];
    for (var i = 0; i < candidates.length; i += 1) {
      var match = /\/(?:c|g\/[^/]+\/c)\/([A-Za-z0-9_-]{6,})/.exec(candidates[i]);
      if (match) return match[1];
      var param = /(?:conversation[_-]?id)=([A-Za-z0-9_-]{6,})/i.exec(candidates[i]);
      if (param) return param[1];
    }
    return null;
  }

  /* One queue per conversation. A brand new chat has no id yet: it gets a
   * provisional scope that is migrated when the URL becomes /c/<id>. */
  function scope(href) {
    var url;
    try {
      url = new URL(href || location.href);
    } catch (error) {
      url = { pathname: '/', hash: '' };
    }
    var id = conversationId(href);
    if (id) return { key: 'conversation:' + id, conversationId: id, provisional: false };
    var path = (url.pathname || '/').replace(/\/+$/, '') || '/';
    return { key: 'page:' + path, conversationId: null, provisional: true };
  }

  /* A provisional scope is promoted when the same tab turns / into /c/<id>. */
  function isPromotion(from, to) {
    return !!from && !!to && from.provisional === true && to.provisional === false;
  }


  /* ------------------------------------------------- reading, whoever asks */

  /* The editable element an event landed in, found from the event target
   * instead of from our own selector list. This is what keeps queueing working
   * even when ChatGPT has renamed the composer out from under us. */
  function editableFrom(node) {
    var el = node;
    if (el && el.nodeType === 3) el = el.parentElement;
    if (!el || el.nodeType !== 1 || typeof el.closest !== 'function') return null;
    var found = null;
    try {
      found = el.closest(X.anyEditor);
    } catch (error) {
      found = null;
    }
    if (found && isVisible(found)) return found;
    return null;
  }

  /* Text of the block the caret sits in: a reading that survives an editor we
   * cannot read as a whole (ProseMirror renders into nested blocks). */
  function caretText(editor) {
    try {
      var selection = window.getSelection && window.getSelection();
      if (!selection || !selection.anchorNode) return '';
      var node = selection.anchorNode;
      if (node.nodeType === 3) node = node.parentElement;
      if (!node || editor && !editor.contains(node) && node !== editor) return '';
      while (node.parentElement && node.parentElement !== editor && editor && editor.contains(node.parentElement)) {
        node = node.parentElement;
      }
      return String(node.textContent || '');
    } catch (error) {
      return '';
    }
  }

  /* Every reading of the composer we can get, longest-lived first. Callers look
   * for a command in all of them, so one broken reading is not fatal. */
  function texts(editor) {
    var out = [];
    if (!editor) return out;
    var push = function (value) {
      var text = String(value == null ? '' : value);
      if (text.trim() && out.indexOf(text) === -1) out.push(text);
    };
    if (typeof editor.value === 'string') push(editor.value);
    var blocks = [];
    try {
      blocks = editor.querySelectorAll(X.editorBlocks);
    } catch (error) {
      blocks = [];
    }
    for (var i = 0; i < blocks.length; i += 1) {
      push(typeof blocks[i].innerText === 'string' ? blocks[i].innerText : blocks[i].textContent);
    }
    push(typeof editor.innerText === 'string' ? editor.innerText : '');
    push(editor.textContent);
    push(caretText(editor));
    return out;
  }

  /* Best whole-composer reading available. */
  function readBest(editor) {
    var primary = readComposer(editor);
    if (primary.trim() || decorationOnly(editor)) return primary;
    var all = texts(editor);
    var longest = '';
    for (var i = 0; i < all.length; i += 1) {
      if (all[i].length > longest.length) longest = all[i];
    }
    return longest;
  }

  /* The composer reached from a node an event happened on. Other text fields
   * (message editing, canvas, dialogs) are left alone. Only when no composer is
   * recognised at all is the field the event landed in trusted. */
  function editorNear(node) {
    var local = editableFrom(node);
    var known = composer();
    // A dialog can hide the composer: its own text boxes are not a stand-in.
    // With no recognised composer, only a field in a form with a send
    // control is trusted: a rename/search/settings field is not the composer.
    if (!known) {
      if (!local || local.closest(X.dialog)) return null;
      var form = local.closest(X.form);
      // Any submit is not enough: an edit/search form's Save must not be
      // queued and cleared. Only a strongly marked send control vouches
      // for it (isMarkedSend includes generic submit/sendish matches).
      return strongSendIn(form) ? local : null;
    }
    if (local) return local === known || known.contains(local) || local.contains(known) ? known : null;
    if (!node) return known;
    var target = node.nodeType === 3 ? node.parentElement : node;
    if (target === known || (target && typeof known.contains === 'function' && known.contains(target))) return known;
    return null;
  }

  /* The editable inside a region (a form, the composer wrapper, …). */
  function editorIn(node) {
    if (!node || node.nodeType !== 1) return null;
    return first(node, S.composer, isEditable) || last(node, [{ selector: X.anyEditor }]) ||
      (node.matches && node.matches(X.anyEditor) && isVisible(node) ? node : null);
  }

  /* True while the extension is pressing a control itself: those clicks are
   * ours and must never be read as user actions. */
  var internalDepth = 0;
  function internal(fn) {
    internalDepth += 1;
    try {
      return fn();
    } finally {
      internalDepth -= 1;
    }
  }
  function isInternal() {
    return internalDepth > 0;
  }

  /* Would pressing this control send the composer? Attribute markers first,
   * then "the last button of the composer", which is where every ChatGPT
   * layout so far has put Send. Never a Stop control. */
  function isSendControl(button, editor) {
    if (!button || button.nodeType !== 1) return false;
    try {
      if (button.matches(X.neverSend) || isStopControl(button)) return false;
    } catch (error) {
      /* Unknown attribute support: keep going. */
    }
    if (button.disabled === true) return false;
    try {
      if (button.matches(X.sendish)) return true;
    } catch (error) {
      /* Keep going. */
    }
    var region = editor ? scopeRegion(editor) : null;
    if (!region || region === document) return false;
    var buttons = [];
    try {
      buttons = region.querySelectorAll(X.anyButton);
    } catch (error) {
      return false;
    }
    for (var i = buttons.length - 1; i >= 0; i -= 1) {
      // Same skips as lastButton: a trailing disabled voice button or a
      // mounted Stop must not make the real Send unrecognisable.
      if (!isVisible(buttons[i]) || isDisabled(buttons[i])) continue;
      try {
        if (buttons[i].matches(X.neverSend) || isStopControl(buttons[i])) continue;
      } catch (error) { /* Keep going. */ }
      return buttons[i] === button || buttons[i].contains(button);
    }
    return false;
  }

  return {
    invalidate: invalidate,
    isVisible: isVisible,
    isDisabled: isDisabled,
    first: first,
    anyVisible: anyVisible,
    composer: composer,
    container: container,
    isEditable: isEditable,
    readComposer: readComposer,
    writeComposer: writeComposer,
    clearComposer: clearComposer,
    forceClear: forceClear,
    hasDraft: hasDraft,
    hasAttachments: hasAttachments,
    attachmentKey: attachmentKey,
    foreignFocus: foreignFocus,
    sendButton: sendButton,
    iconOf: iconOf,
    lastButton: lastButton,
    pressEnter: pressEnter,
    stopVisible: stopVisible,
    streamingVisible: streamingVisible,
    generating: generating,
    transcriptRoot: transcriptRoot,
    transcriptText: transcriptText,
    transcriptLength: transcriptLength,
    userTurns: userTurns,
    userTurnTexts: userTurnTexts,
    openingParts: openingParts,
    hasAtoms: hasAtoms,
    plainDraft: plainDraft,
    lastAssistantTurn: lastAssistantTurn,
    countInTranscript: countInTranscript,
    countInUserTurns: countInUserTurns,
    answerCount: answerCount,
    noticeKey: noticeKey,
    isMarkedSend: isMarkedSend,
    blockingDialog: blockingDialog,
    errorMarks: errorMarks,
    errorVisible: errorVisible,
    limitMarks: limitMarks,
    limitVisible: limitVisible,
    isStopControl: isStopControl,
    conversationId: conversationId,
    scope: scope,
    isPromotion: isPromotion,
    editableFrom: editableFrom,
    editorNear: editorNear,
    editorIn: editorIn,
    caretText: caretText,
    texts: texts,
    readBest: readBest,
    internal: internal,
    isInternal: isInternal,
    isSendControl: isSendControl,
    scopeRegion: scopeRegion
  };
})();
