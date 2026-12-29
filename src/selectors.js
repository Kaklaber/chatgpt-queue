/* ChatGPT Queue — every DOM detail the extension knows lives in this file.
 *
 * Rules for editing:
 *  - No generated class names (x1abc2de style) and no reliance on English
 *    button labels: the UI is localised, so labels are useless in most locales.
 *  - Each list is ordered best-first. The first entry that matches a *visible*
 *    element wins; later entries are structural fallbacks.
 *  - `verified` records what was actually observed in a real page, and when.
 *    Anything marked unverified was written from the DOM shapes documented by
 *    github.com/technway/ai-chat-queue and github.com/nhtofa/chatgpt-message-queue
 *    plus historic chatgpt.com markup, and needs a signed-in page to confirm.
 */
var FQ_SELECTORS = {
  /* Verified 2026-12-27 on https://chatgpt.com/ (signed out): a <textarea
   * id="mobile-composer-prompt" name="prompt"> inside the composer <form>. */
  composer: [
    /* Verified 2026-12-27 on a signed-in page: ProseMirror inside a
     * [data-composer-markdown] wrapper, with role=textbox. */
    { selector: '[data-composer-markdown] [contenteditable="true"], [data-composer-markdown][contenteditable="true"]', verified: 'live, signed in' },
    { selector: '#prompt-textarea', verified: 'signed-in, historic (unverified today)' },
    { selector: 'div[contenteditable="true"][data-testid="prompt-textarea"]', verified: 'signed-in (unverified today)' },
    { selector: '[data-testid="prompt-textarea"]', verified: 'signed-in (unverified today)' },
    { selector: 'textarea#mobile-composer-prompt', verified: 'live, signed out' },
    { selector: 'textarea[name="prompt"]', verified: 'live, signed out' },
    { selector: 'textarea[data-testid="prompt-textarea"]', verified: 'unverified' },
    { selector: 'textarea[name="prompt-textarea"]', verified: '2026 research fallback' },
    { selector: 'textarea[data-id="root"]', verified: '2026 research fallback' },
    { selector: '[data-composer-markdown][contenteditable="true"]', verified: 'unverified' },
    { selector: '#mobile-composer-prompt', verified: 'live, signed out' },
    { selector: 'textarea.wm-composer-textarea', verified: 'unverified' },
    { selector: 'form textarea', verified: 'structural fallback' },
    { selector: 'form [contenteditable="true"][role="textbox"]', verified: 'structural fallback' }
  ],

  /* Used to place the panel and to scope the send button. */
  composerContainer: [
    { selector: '[data-testid="composer"]', verified: 'unverified' },
    { selector: '[data-testid="composer-wrapper"]', verified: 'unverified' },
    { selector: '[data-chatgpt-composer]', verified: 'unverified' },
    { selector: 'form', verified: 'live, signed out (composer form)' }
  ],

  /* Verified 2026-12-27: exactly one button[type="submit"] in the composer
   * form, carrying aria-disabled="true" while the box is empty. */
  send: [
    /* Verified 2026-12-27 on a signed-in page: the composer has *no* submit
     * button at all. The send control is the last <button> in the composer
     * <form> and its icon carries the semantic class `icon-primary-action`. */
    { selector: 'button[data-testid="send-button"]', verified: 'live 2026, aria-label Send prompt' },
    { selector: '#composer-submit-button', verified: '2026 research' },
    { selector: 'button[data-testid="composer-submit-button"]', verified: 'unverified' },
    { selector: 'button:has(svg.icon-primary-action)', verified: 'live, signed in' },
    { selector: '[data-composer-submit]', verified: 'unverified' },
    { selector: 'button[type="submit"]', verified: 'live, signed out' },
    { selector: 'form button[type="submit"]', verified: 'live, signed out' }
  ],

  /* Absence of these is our "the reply is finished" signal. */
  stop: [
    { selector: 'button[data-testid="stop-button"]', verified: 'signed-in (unverified today)' },
    { selector: 'button[data-testid="composer-stop-button"]', verified: 'unverified' },
    { selector: 'button[aria-label="Stop generating"]', verified: '2026 research, English UI only' },
    { selector: 'button[aria-label="Stop"]', verified: 'live 2026, English UI only' },
    { selector: 'use[href="#lightweight-composer-stop"]', verified: 'live symbol id, signed out' },
    { selector: 'svg use[href$="-stop"]', verified: 'structural' },
    { selector: 'form button[aria-label*="stop" i]', verified: 'unverified, English UI only' }
  ],

  /* Extra "a turn is still running" markers. */
  streaming: [
    { selector: '[data-is-streaming="true"]', verified: 'unverified' },
    { selector: '[data-streaming="true"]', verified: 'unverified' },
    { selector: '[aria-busy="true"]', verified: 'structural, filtered to the transcript' }
  ],

  userTurn: [
    { selector: '[data-message-author-role="user"]', verified: 'signed-in (unverified today)' },
    { selector: '[data-turn="user"]', verified: 'unverified' },
    { selector: '[data-author-role="user"]', verified: 'unverified' }
  ],

  assistantTurn: [
    { selector: '[data-message-author-role="assistant"]', verified: 'signed-in (unverified today)' },
    { selector: '[data-turn="assistant"]', verified: 'unverified' },
    { selector: '[data-author-role="assistant"]', verified: 'unverified' },
    { selector: '[data-markdown-text-style="assistant-message"]', verified: '2026 research, newer layout' }
  ],

  transcript: [
    { selector: 'main', verified: 'live, signed out' },
    { selector: '[role="main"]', verified: 'structural' },
    { selector: '[role="log"]', verified: 'structural' },
    { selector: '[data-testid="conversation"]', verified: 'unverified' }
  ],

  /* A turn ended in an error: pause so nothing piles up behind it. */
  error: [
    { selector: '[data-testid="conversation-turn-error-message"]', verified: 'unverified' },
    { selector: '[data-testid="error-message"]', verified: 'unverified' },
    { selector: '[data-testid="retry-button"]', verified: 'unverified' },
    { selector: '[data-testid*="error" i]', verified: 'heuristic' }
  ],

  /* Usage-limit notices. Heuristic: the copy is localised, the test ids are not. */
  limit: [
    { selector: '[data-testid*="usage" i]', verified: 'heuristic' },
    { selector: '[data-testid*="limit" i]', verified: 'heuristic' },
    { selector: '[data-testid*="quota" i]', verified: 'heuristic' }
  ],

  /* A modal in the way (login wall, tutorial, tool approval): never type into
   * the composer while one is open. */
  blockingDialog: [
    { selector: '[role="dialog"][aria-modal="true"]', verified: 'structural' },
    { selector: '[role="alertdialog"]', verified: 'structural' },
    { selector: 'dialog[open]', verified: 'structural' }
  ],

  /* Anything attached to the draft means a send would carry files. */
  attachments: [
    { selector: '[data-testid*="attachment"]', verified: 'unverified' },
    { selector: '[data-composer-attachments]', verified: 'unverified' },
    { selector: 'input[type="file"]', verified: 'structural' }
  ]
};

/* Structural helpers used by the queue logic. These are element kinds, not
 * ChatGPT-specific hooks, but they live here so that every CSS string in the
 * extension can be found in one file. */
var FQ_STRUCTURE = {
  form: 'form',
  submit: 'button[type="submit"]',
  anyEditor: 'textarea, [contenteditable="true"], [contenteditable=""], [contenteditable="plaintext-only"]',
  /* Attribute markers of a send control. Never the visible label: it is
   * translated. `sendish` is only used to recognise a click we should cancel. */
  sendish: 'button[type="submit"], [data-testid*="send" i], [id*="submit" i], [name*="submit" i], [class*="send-button" i]',
  anyButton: 'button, [role="button"]',
  editorBlocks: ':scope > p, :scope > div, :scope > ul, :scope > ol, :scope > pre, :scope > blockquote, ' +
    ':scope > h1, :scope > h2, :scope > h3, :scope > h4, :scope > h5, :scope > h6, :scope > table',
  blockTags: 'p, div, ul, ol, pre, blockquote, h1, h2, h3, h4, h5, h6, table',
  dialog: '[role="dialog"], [role="alertdialog"], [aria-modal="true"], dialog',
  /* A non-editable object inside the editor (a mention or tool pill), and the
   * editor's own drawings, which are not one. */
  atom: '[contenteditable="false"]',
  decoration: '.ProseMirror-widget, [aria-hidden="true"], [class*="placeholder" i]',
  fileInput: 'input[type="file"]',
  /* Inputs that hold no typing: focus on one is no reason to wait. */
  nonTextInput: 'input[type="checkbox"], input[type="radio"], input[type="button"], input[type="submit"], ' +
    'input[type="reset"], input[type="file"], input[type="range"], input[type="color"], input[type="image"]',
  /* The parts of an icon that say which icon it is. */
  iconShapes: 'use, path, rect, circle, ellipse, polygon, line, polyline, img',
  /* A control that looks like Stop must never be pressed as "send". */
  neverSend: '[data-testid*="stop" i], [aria-label*="stop" i]',
  busyMarker: '[aria-busy="true"]',
  /* Introspection only, used to describe the page in a debug report. */
  anyTestId: '[data-testid]',
  main: 'main'
};

/* Nodes that must never be read as part of the conversation transcript:
 * our own UI, the composer, and navigation chrome. */
var FQ_TRANSCRIPT_SKIP = 'script, style, nav, aside, header, footer, form, [aria-hidden="true"], #fq-root';
