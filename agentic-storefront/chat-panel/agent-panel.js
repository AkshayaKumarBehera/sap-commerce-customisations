/**
 * <occ-agent-panel> — framework-agnostic shopping assistant panel.
 *
 * Works in the Spartacus (Composable Storefront) shell or any page. It streams
 * replies from the agent service and renders the service's structured UI
 * blocks (product lists, detail, comparison, stores, cart) with its own components,
 * so prices shown are the OCC values, never model-written text.
 *
 * Attributes:
 *   endpoint       Agent service origin. Default: same origin as the page.
 *   product-path   Product page URL template. Default: "/product/{code}" (Spartacus default route).
 *   heading        Panel title. Default: "Shopping assistant".
 *   greeting       First message of a conversation. Default: the shopping greeting below.
 *   suggestions    Example questions shown as buttons under the greeting, separated by "|".
 *                  Default: electronics examples (set this on other stores, e.g. B2B tools).
 *   open           Start expanded.
 *   voice-lang     Speech language (BCP 47, e.g. "en-US"). Default: the page's <html lang>, else en-US.
 *
 * Voice (browser speech, Web Speech API): a mic button beside Send where the browser can
 * recognise speech (Chrome, Edge, Safari). The words fill the input as you speak and are sent
 * when you stop. After a spoken message, replies are read aloud until you type again. Confirm
 * cards are only ever confirmed by a tap: their summary is read out with "tap Confirm", and a
 * spoken "yes" or "confirm" while a card is open is answered here, never sent as a message.
 * Hands-free (the mic button in the header, remembered): while the panel is open it listens, sends each
 * sentence when you pause, reads the reply and listens again; never while it is speaking. Say
 * "stop listening", tap it again or close the panel to stop.
 *
 * Properties:
 *   getAccessToken  async () => string | undefined. Supply the shopper's OCC token
 *                   (e.g. from Spartacus AuthService) to get customer-specific prices.
 *   getCartId       async () => string | undefined. The storefront's anonymous cart guid
 *                   (Spartacus ActiveCartFacade.getActiveCartId), so the agent adds to
 *                   that cart. Without it the panel keeps the cart the agent created.
 *                   Signed-in shoppers' carts are found from the token; when a guest
 *                   signs in, the agent merges the guest cart into theirs.
 *
 * Events:
 *   agent-product-select  detail: { code, name? }. Cancelable; if not prevented, the panel
 *                         navigates to product-path. Spartacus should prevent it and
 *                         route with RoutingService instead.
 *   agent-cart-changed    detail: { userId, cartId, totalUnits }. The agent changed the cart.
 *                         Spartacus should reload it (MultiCartFacade.loadCart) so the
 *                         mini-cart updates.
 */
(() => {
  const SESSION_KEY = "occ-agent-panel:session";
  const CART_KEY = "occ-agent-panel:cart";
  const TOOL_LABELS = {
    search_products: "Searching the catalog",
    get_product_details: "Reading product details",
    compare_products: "Comparing products",
    get_related_products: "Finding related products",
    get_reviews: "Reading reviews",
    list_orders: "Looking up your orders",
    get_order: "Reading the order",
    get_checkout_options: "Checking your saved address and payment",
    set_checkout_details: "Setting up checkout",
    place_order: "Preparing the order summary",
    "commit:place_order": "Placing your order",
    list_returns: "Looking up your returns",
    create_return: "Preparing the return",
    "commit:create_return": "Requesting the return",
    cancel_order: "Preparing the cancellation",
    "commit:cancel_order": "Cancelling",
    list_tickets: "Looking up your support tickets",
    get_ticket: "Reading the ticket",
    create_ticket: "Opening a support ticket",
    reply_to_ticket: "Sending your reply",
    track_order: "Tracking your parcels",
    get_store_info: "Checking the store's information",
    list_cost_centers: "Checking your cost centres",
    reorder: "Reordering",
    request_quote: "Drafting the quote",
    list_quotes: "Looking up your quotes",
    get_quote: "Reading the quote",
    comment_on_quote: "Adding your comment",
    submit_quote: "Preparing the quote submission",
    "commit:submit_quote": "Submitting the quote",
    cancel_quote: "Preparing the cancellation",
    "commit:cancel_quote": "Cancelling the quote",
    accept_quote: "Moving the offer to your cart",
    list_approvals: "Checking orders waiting for approval",
    get_approval: "Reading the order to approve",
    decide_approval: "Preparing the decision",
    "commit:decide_approval": "Recording your decision",
    schedule_replenishment: "Preparing the schedule",
    "commit:schedule_replenishment": "Scheduling the replenishment",
    list_replenishments: "Looking up your replenishment orders",
    list_budgets: "Checking your budgets",
    cancel_replenishment: "Preparing to stop it",
    "commit:cancel_replenishment": "Stopping the replenishment",
    list_coupons: "Checking your coupons",
    watch_product: "Setting a stock alert",
    list_watched_products: "Checking your stock alerts",
    unwatch_product: "Removing the stock alert",
    handoff_to_human: "Passing this to customer service",
    find_stores: "Finding stores",
    check_store_stock: "Checking store stock",
    semantic_search: "Searching the catalog",
    view_cart: "Reading your cart",
    add_to_cart: "Adding to your cart",
    update_cart_entry: "Updating your cart",
  };
  const STOCK_LABELS = { inStock: "In stock", lowStock: "Low stock", outOfStock: "Out of stock" };
  const DEFAULT_GREETING =
    "Hi! I can search the catalog, compare products, check store stock and add items to your cart. What are you looking for?";
  const SUGGESTIONS = [
    "Compact camera for travel under $300",
    "Something to film my kids' football games",
    "Compare your two best-rated tripods",
    "Which stores near Tokyo have the EOS 450D?",
    "What's your return policy?",
  ];

  const css = /* css */ `
    :host {
      --agent-accent: #0a6ed1;
      --agent-accent-ink: #ffffff;
      --agent-bg: #ffffff;
      --agent-surface: #f5f6f7;
      --agent-ink: #1d2d3e;
      --agent-muted: #5b6b7c;
      --agent-border: #d9dee3;
      --agent-warn-bg: #fff4e5;
      --agent-warn-ink: #8a4b00;
      --agent-radius: 12px;
      position: fixed; right: 20px; bottom: 20px; z-index: 1000;
      font: 14px/1.45 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
      color: var(--agent-ink);
    }
    @media (prefers-color-scheme: dark) {
      :host(:not([theme="light"])) {
        --agent-bg: #1b1f24; --agent-surface: #262b31; --agent-ink: #e8ecef;
        --agent-muted: #a3adb8; --agent-border: #39414a; --agent-accent: #4aa3ff; --agent-accent-ink: #0b1a29;
        --agent-warn-bg: #3a2a12; --agent-warn-ink: #ffcf8a;
      }
    }
    * { box-sizing: border-box; }
    button { font: inherit; cursor: pointer; }
    .launcher {
      border: 0; border-radius: 999px; padding: 12px 18px; background: var(--agent-accent);
      color: var(--agent-accent-ink); font-weight: 600; box-shadow: 0 6px 20px rgb(0 0 0 / .2);
    }
    .panel {
      width: min(420px, calc(100vw - 32px)); height: min(640px, calc(100vh - 40px));
      background: var(--agent-bg); border: 1px solid var(--agent-border); border-radius: var(--agent-radius);
      box-shadow: 0 12px 40px rgb(0 0 0 / .22); display: flex; flex-direction: column; overflow: hidden;
    }
    :host(:not([open])) .panel, :host([open]) .launcher { display: none; }
    header {
      display: flex; align-items: center; gap: 8px; padding: 12px 14px;
      border-bottom: 1px solid var(--agent-border); font-weight: 600;
    }
    header .title { flex: 1; }
    .launcher .badge { display: inline-block; min-width: 18px; margin-left: 8px; padding: 0 5px; border-radius: 999px; background: var(--agent-bg); color: var(--agent-accent); font-size: 12px; line-height: 18px; text-align: center; }
    .launcher .badge[hidden] { display: none; }
    .inbox { border-bottom: 1px solid var(--agent-border); padding: 8px 12px; max-height: 40%; overflow: auto; background: var(--agent-surface); }
    .inbox:empty { display: none; }
    .inbox .heading { font-size: 12px; color: var(--agent-muted); margin-bottom: 4px; }
    .inbox .note { padding: 6px 0; border-top: 1px solid var(--agent-border); font-size: 13px; }
    .inbox .note:first-of-type { border-top: 0; }
    .inbox .note .text { color: var(--agent-muted); font-size: 12px; margin: 2px 0 4px; }
    .inbox .note button { border: 0; background: none; color: var(--agent-accent); padding: 0; margin-right: 12px; font-size: 12px; }
    header button { border: 0; background: none; color: var(--agent-muted); font-size: 18px; padding: 2px 6px; border-radius: 6px; }
    header button:hover { background: var(--agent-surface); }
    .log { flex: 1; overflow-y: auto; padding: 14px; display: flex; flex-direction: column; gap: 12px; }
    .msg { max-width: 100%; display: flex; flex-direction: column; gap: 8px; }
    .msg.user { align-self: flex-end; max-width: 85%; background: var(--agent-accent); color: var(--agent-accent-ink); padding: 8px 12px; border-radius: 14px 14px 4px 14px; white-space: pre-wrap; }
    .text p { margin: 0 0 6px; } .text p:last-child { margin: 0; }
    .text ul { margin: 0 0 6px; padding-left: 20px; }
    .text code { background: var(--agent-surface); padding: 0 4px; border-radius: 4px; }
    .text .md-table { margin: 0 0 6px; }
    .text .md-table th { white-space: nowrap; }
    .status { color: var(--agent-muted); font-size: 12px; display: flex; align-items: center; gap: 6px; }
    .status::before { content: ""; width: 8px; height: 8px; border-radius: 50%; background: var(--agent-accent); animation: pulse 1s infinite alternate; }
    @keyframes pulse { from { opacity: .3; } to { opacity: 1; } }
    .notice { font-size: 12px; padding: 8px 10px; border-radius: 8px; background: var(--agent-surface); color: var(--agent-muted); }
    .notice.warn, .notice.error { background: var(--agent-warn-bg); color: var(--agent-warn-ink); }
    .block-title { font-size: 12px; color: var(--agent-muted); margin-bottom: 4px; }
    .block-title::first-letter { text-transform: uppercase; }
    .cards { display: flex; gap: 8px; overflow-x: auto; padding-bottom: 4px; scroll-snap-type: x mandatory; }
    .card {
      flex: 0 0 150px; scroll-snap-align: start; border: 1px solid var(--agent-border); border-radius: 10px;
      background: var(--agent-bg); padding: 8px; text-align: left; color: inherit; display: flex; flex-direction: column; gap: 4px;
    }
    .card:hover { border-color: var(--agent-accent); }
    .card img, .ph { width: 100%; height: 96px; object-fit: contain; background: #fff; border-radius: 6px; }
    .ph { background: var(--agent-surface); display: flex; align-items: center; justify-content: center; color: var(--agent-muted); }
    .ph svg { width: 40%; height: 40%; max-width: 32px; max-height: 32px; }
    .card .name { font-size: 12px; line-height: 1.3; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; min-height: 2.6em; }
    .price { font-weight: 700; }
    .meta { font-size: 11px; color: var(--agent-muted); }
    .detail { display: grid; grid-template-columns: 96px 1fr; gap: 10px; border: 1px solid var(--agent-border); border-radius: 10px; padding: 10px; }
    .detail .card { border: 0; padding: 0; flex: none; }
    dl { margin: 0; display: grid; grid-template-columns: auto 1fr; gap: 2px 8px; font-size: 12px; }
    dt { color: var(--agent-muted); } dd { margin: 0; }
    .table-wrap { overflow-x: auto; border: 1px solid var(--agent-border); border-radius: 10px; }
    table { border-collapse: collapse; font-size: 12px; min-width: 100%; }
    th, td { padding: 6px 8px; border-bottom: 1px solid var(--agent-border); text-align: left; vertical-align: top; }
    tr:last-child td { border-bottom: 0; }
    thead th { background: var(--agent-surface); }
    th button { border: 0; background: none; color: var(--agent-accent); padding: 0; text-align: left; font-weight: 600; }
    tbody th { color: var(--agent-muted); font-weight: 500; white-space: nowrap; }
    .stores { list-style: none; margin: 0; padding: 0; border: 1px solid var(--agent-border); border-radius: 10px; }
    .stores li { padding: 8px 10px; border-bottom: 1px solid var(--agent-border); display: flex; justify-content: space-between; gap: 8px; }
    .stores li:last-child { border-bottom: 0; }
    .pill { font-size: 11px; padding: 2px 8px; border-radius: 999px; background: var(--agent-surface); white-space: nowrap; align-self: flex-start; }
    .cart { border: 1px solid var(--agent-border); border-radius: 10px; overflow: hidden; }
    .cart .line { display: grid; grid-template-columns: 44px 1fr auto; gap: 8px; align-items: center; padding: 8px 10px; border-bottom: 1px solid var(--agent-border); }
    .cart .empty { padding: 8px 10px; font-size: 12px; color: var(--agent-muted); border-bottom: 1px solid var(--agent-border); }
    .cart .line.changed { background: var(--agent-surface); }
    .cart .line img, .cart .line .ph { width: 44px; height: 44px; object-fit: contain; background: #fff; border-radius: 6px; }
    .cart .line .ph { background: var(--agent-surface); }
    .cart .line button { border: 0; background: none; padding: 0; color: inherit; text-align: left; font-size: 12px; line-height: 1.3; }
    .cart .line button:hover { color: var(--agent-accent); }
    .cart .qty { font-size: 11px; color: var(--agent-muted); }
    .cart .amount { font-size: 12px; font-weight: 600; white-space: nowrap; }
    .cart .totals { padding: 8px 10px; font-size: 12px; display: grid; grid-template-columns: 1fr auto; gap: 2px 8px; }
    .cart .totals .grand { font-weight: 700; font-size: 13px; }
    .cart .promo { padding: 0 10px 8px; font-size: 11px; color: var(--agent-muted); }
    .cart .promo.applied { color: #1e7b34; }
    .cart .line.text-only { grid-template-columns: 1fr auto; }
    .cart .totals .label { color: var(--agent-muted); }
    .cart.confirm { border-color: var(--agent-accent); }
    .cart.confirm .totals + .totals { border-top: 1px solid var(--agent-border); }
    .cart .actions { display: flex; gap: 8px; padding: 8px 10px; }
    .cart .actions button { flex: 0 0 auto; border: 1px solid var(--agent-border); background: var(--agent-bg); color: var(--agent-ink); border-radius: 8px; padding: 6px 12px; font-size: 12px; }
    .cart .actions button.primary { background: var(--agent-accent); color: var(--agent-accent-ink); border-color: var(--agent-accent); font-weight: 600; }
    .cart .actions button:disabled { opacity: 0.5; cursor: default; }
    .cart .confirm-state { padding: 0 10px 8px; font-size: 11px; color: var(--agent-muted); }
    .cart .confirm-state:empty { display: none; }
    .cart .meta-row { padding: 8px 10px; font-size: 11px; color: var(--agent-muted); border-bottom: 1px solid var(--agent-border); }
    .cart .order-row { display: flex; justify-content: space-between; align-items: center; gap: 8px; width: 100%; border: 0; border-bottom: 1px solid var(--agent-border); background: none; color: inherit; padding: 8px 10px; text-align: left; font-size: 12px; }
    .cart .order-row:last-child { border-bottom: 0; }
    .cart .care { padding: 8px 10px; border-bottom: 1px solid var(--agent-border); }
    .cart .care:last-child { border-bottom: 0; }
    .cart .msg { padding: 6px 0; border-top: 1px solid var(--agent-border); font-size: 12px; white-space: pre-wrap; }
    .cart .msg.store { padding-left: 8px; border-left: 2px solid var(--agent-accent, currentColor); }
    .cart .order-row:hover { background: var(--agent-surface); }
    .cart .order-row .qty { display: block; }
    .budget-row { padding: 0 0 4px; border: 0; }
    .budget-row .amount.over { color: #b00; }
    .budget-bar { height: 6px; border-radius: 3px; background: var(--agent-border); overflow: hidden; margin: 2px 0 4px; }
    .budget-bar span { display: block; height: 100%; background: var(--agent-accent); }
    .budget-bar span.over { background: #b00; }
    .pill.inStock { color: #1e7b34; } .pill.lowStock { color: #a35b00; } .pill.outOfStock { color: #b00; }
    .suggestions { display: flex; flex-wrap: wrap; gap: 6px; }
    .suggestions button { border: 1px solid var(--agent-border); background: var(--agent-bg); color: var(--agent-ink); border-radius: 999px; padding: 6px 10px; font-size: 12px; }
    .suggestions button:hover { border-color: var(--agent-accent); }
    form { display: flex; gap: 8px; padding: 10px; border-top: 1px solid var(--agent-border); }
    textarea {
      flex: 1; resize: none; font: inherit; color: inherit; background: var(--agent-surface);
      border: 1px solid transparent; border-radius: 10px; padding: 8px 10px; max-height: 120px;
    }
    textarea:focus { outline: none; border-color: var(--agent-accent); }
    form button { border: 0; border-radius: 10px; padding: 0 14px; background: var(--agent-accent); color: var(--agent-accent-ink); font-weight: 600; }
    form button:disabled { opacity: .5; cursor: default; }
    form button.mic { display: inline-flex; align-items: center; justify-content: center; padding: 0 10px; background: var(--agent-surface); color: var(--agent-ink); border: 1px solid var(--agent-border); }
    button.mic svg, button.hands-free svg { display: block; }
    form button.mic[hidden] { display: none; }
    form button.mic.listening { background: #c62828; color: #fff; border-color: #c62828; animation: agent-pulse 1.2s ease-in-out infinite; }
    form button.mic.speaking { border-color: var(--agent-accent); color: var(--agent-accent); }
    header button.hands-free[hidden] { display: none; }
    header button.hands-free { display: inline-flex; align-items: center; }
    header button.hands-free[aria-pressed="true"] { background: var(--agent-accent); color: var(--agent-accent-ink); border-radius: 6px; }
    @keyframes agent-pulse { 50% { opacity: .65; } }
    @media (prefers-reduced-motion: reduce) { form button.mic.listening { animation: none; } }
    @media (max-width: 480px) {
      :host([open]) { inset: 0; }
      :host([open]) .panel { width: 100vw; height: 100dvh; border-radius: 0; border: 0; }
    }
  `;

  function el(tag, attrs = {}, ...children) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v === undefined || v === null || v === false) continue;
      if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
      else if (k === "className") node.className = v;
      else node.setAttribute(k, v === true ? "" : String(v));
    }
    // Any depth: blocks pass lists of [label, value] pairs.
    for (const c of children.flat(Infinity)) if (c !== undefined && c !== null && c !== false) node.append(c);
    return node;
  }

  function escapeHtml(s) {
    return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  }

  const TABLE_ROW = /^\s*\|.*\|?\s*$/;
  const TABLE_SEPARATOR = /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/;
  const cellsOf = (line) => line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());

  /** Pipe table: a header row only when the second row is a "---|---" separator. */
  function renderTable(rows, inline) {
    const hasHeader = rows.length > 1 && TABLE_SEPARATOR.test(rows[1]);
    const head = hasHeader ? `<thead><tr>${cellsOf(rows[0]).map((c) => `<th>${inline(c)}</th>`).join("")}</tr></thead>` : "";
    const body = rows
      .slice(hasHeader ? 2 : 0)
      .filter((r) => !TABLE_SEPARATOR.test(r))
      .map((r) => `<tr>${cellsOf(r).map((c) => `<td>${inline(c)}</td>`).join("")}</tr>`)
      .join("");
    return `<div class="table-wrap md-table"><table>${head}<tbody>${body}</tbody></table></div>`;
  }

  /** Minimal, safe markdown: paragraphs, "- " lists, pipe tables, **bold**, `code`. Input is escaped first. */
  function renderMarkdown(src) {
    const inline = (s) =>
      escapeHtml(s).replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>").replace(/`([^`]+)`/g, "<code>$1</code>");
    const out = [];
    let list = null;
    let table = null;
    const flush = () => {
      if (list) out.push(`<ul>${list.join("")}</ul>`);
      if (table) out.push(renderTable(table, inline));
      list = table = null;
    };
    for (const line of src.split("\n")) {
      if (TABLE_ROW.test(line) && line.includes("|", line.indexOf("|") + 1)) {
        if (list) flush();
        (table ??= []).push(line);
        continue;
      }
      const item = /^\s*(?:[-*]|\d+\.)\s+(.*)$/.exec(line);
      if (item) {
        if (table) flush();
        (list ??= []).push(`<li>${inline(item[1])}</li>`);
        continue;
      }
      flush();
      if (line.trim()) out.push(`<p>${inline(line)}</p>`);
    }
    flush();
    return out.join("");
  }

  const Recognition = globalThis.SpeechRecognition ?? globalThis.webkitSpeechRecognition;
  /** A spoken go-ahead: never sent while a confirmation card waits (tap only). */
  const SPOKEN_YES = /^(?:[\s,.!]*(?:yes|yeah|yep|ok(?:ay)?|sure|please|confirm(?:ed)?|go ahead|do it|place (?:it|the order)|approve(?: it)?|submit(?: it)?|that's right|correct)\b)+[\s,.!]*$/i;

  const HANDS_FREE_KEY = "occ-agent-hands-free";
  /** Outline microphone icon (static markup, drawn in the button's text colour). */
  const MIC_SVG =
    '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><line x1="12" x2="12" y1="19" y2="22"/></svg>';
  function micIcon() {
    const t = document.createElement("template");
    t.innerHTML = MIC_SVG;
    return t.content.firstElementChild;
  }
  /** Spoken ways to end hands-free listening. */
  const STOP_LISTENING = /^\s*(stop( listening)?|hands[- ]?free off|that'?s all|goodbye|bye)[\s.!]*$/i;

  /** Quiet time after the last recognised words before the sentence is sent. */
  const END_OF_SPEECH_MS = 800;

  /** Below this recogniser confidence the words wait in the box instead of being sent. */
  const LOW_CONFIDENCE = 0.45;
  /** Words of a shopping request: used to pick between the recogniser's close guesses. */
  const STORE_WORDS = /\b(order|orders|cart|basket|checkout|check out|buy|add|remove|price|stock|deliver(y)?|return|cancel|quote|approv\w*|reorder|coupon|voucher|track|camera|lens|tripod|drill|show|find|compare|place)\b/i;

  /** Assistant markdown as speech: no tables, markers or code ticks. */
  function speechOf(md) {
    let table = false;
    const lines = [];
    for (const line of md.split("\n")) {
      if (TABLE_ROW.test(line) && line.includes("|", line.indexOf("|") + 1)) { table = true; continue; }
      const t = line.replace(/\|/g, ", ").replace(/^\s*(?:[-*]|\d+\.)\s+/, "").replace(/\*\*(.+?)\*\*/g, "$1").replace(/`([^`]+)`/g, "$1").trim();
      if (t) lines.push(t);
    }
    if (table) lines.push("The details are in the table on screen.");
    // Product codes in brackets ("(3514519)") are for the screen, not for listening.
    return lines.join(" ").replace(/\s*\(\s*(?:code\s*)?[A-Z0-9_-]*\d{4,}[A-Z0-9_-]*\s*\)/gi, "");
  }

  class OccAgentPanel extends HTMLElement {
    constructor() {
      super();
      this.getAccessToken = undefined;
      this.getCartId = undefined;
      this.sessionId = this.#load();
      this.cartId = this.#loadCart();
      this.busy = false;
      const root = this.attachShadow({ mode: "open" });
      root.append(el("style", {}, css));

      this.badge = el("span", { className: "badge", hidden: true, "aria-label": "unread messages" });
      this.launcher = el("button", { className: "launcher", part: "launcher", onclick: () => this.toggle(true) }, "Ask our assistant", this.badge);
      // Proactive messages from the store (order updates, back in stock, approvals, idle cart): Phase 5b.
      this.inboxEl = el("div", { className: "inbox", "aria-live": "polite" });
      this.log = el("div", { className: "log", role: "log", "aria-live": "polite" });
      this.input = el("textarea", {
        rows: 1,
        placeholder: "Ask about products, stock or stores…",
        "aria-label": "Message",
        onkeydown: (e) => {
          if (this.recognition && this.handsFree && e.key.length === 1) {
            this.typingPause = true; // typing: stop listening until this message is answered
            this.recognition.abort();
          }
          if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            this.form.requestSubmit();
          }
        },
      });
      this.sendBtn = el("button", { type: "submit" }, "Send");
      // Voice: browser speech recognition and synthesis, where available.
      this.voiceMode = false;
      this.recognition = undefined;
      this.speaking = false;
      this.handsFree = Boolean(Recognition) && this.#loadHandsFree();
      this.listenFailures = 0;
      this.typingPause = false;
      this.handsFreeBtn = el("button", {
        type: "button", className: "hands-free", title: "Hands-free: listen without tapping", "aria-label": "Hands-free listening",
        "aria-pressed": String(this.handsFree), hidden: !Recognition,
        onclick: () => this.#setHandsFree(!this.handsFree),
      }, micIcon());
      this.micBtn = el("button", {
        type: "button", className: "mic", title: "Speak", "aria-label": "Speak your question", hidden: !Recognition,
        onclick: () => this.#toggleListening(),
      }, micIcon());
      this.form = el("form", {
        onsubmit: (e) => {
          e.preventDefault();
          this.voiceMode = false; // typed: stop reading replies aloud
          this.send(this.input.value);
        },
      }, this.input, this.micBtn, this.sendBtn);
      this.titleEl = el("span", { className: "title" });
      const panel = el(
        "section",
        { className: "panel", part: "panel", role: "dialog", "aria-label": "Shopping assistant" },
        el("header", {}, this.titleEl,
          this.handsFreeBtn,
          el("button", { title: "New conversation", "aria-label": "New conversation", onclick: () => this.reset() }, "↺"),
          el("button", { title: "Close", "aria-label": "Close", onclick: () => this.toggle(false) }, "×")),
        this.inboxEl,
        this.log,
        this.form,
      );
      root.append(this.launcher, panel);
      this.#welcome();
    }

    static get observedAttributes() {
      return ["heading", "greeting", "suggestions"];
    }

    connectedCallback() {
      this.titleEl.textContent = this.getAttribute("heading") || "Shopping assistant";
      // The host sets getAccessToken after the element upgrades: check shortly, then every minute.
      setTimeout(() => this.#refreshInbox(), 1500);
      this.inboxTimer = setInterval(() => this.#refreshInbox(), 60000);
    }

    disconnectedCallback() {
      clearInterval(this.inboxTimer);
      this.#stopVoice();
    }

    /** Fetches the signed-in user's messages; shows unread ones and the launcher badge. */
    async #refreshInbox() {
      const token = await this.getAccessToken?.().catch(() => undefined);
      if (!token) {
        this.badge.hidden = true;
        this.inboxEl.replaceChildren();
        return;
      }
      try {
        const res = await fetch(`${this.getAttribute("endpoint") ?? ""}/api/inbox`, { headers: { authorization: `Bearer ${token}` } });
        if (!res.ok) return;
        const { messages = [], unread = 0 } = await res.json();
        this.badge.textContent = String(unread);
        this.badge.hidden = unread === 0;
        const fresh = messages.filter((m) => !m.read).slice(0, 5);
        // Text from the store's data: always inserted as text, never as HTML.
        this.inboxEl.replaceChildren(
          ...(fresh.length
            ? [
                el("div", { className: "heading" }, "Messages"),
                ...fresh.map((m) =>
                  el("div", { className: "note" },
                    el("strong", {}, m.title),
                    el("div", { className: "text" }, m.text),
                    el("button", { type: "button", onclick: () => { this.#markRead([m.id]); this.send(m.prompt); } }, "Ask the assistant"),
                    el("button", { type: "button", onclick: () => this.#markRead([m.id]) }, "Dismiss"))),
              ]
            : []),
        );
      } catch {
        // The inbox is a nice-to-have: never break the chat over it.
      }
    }

    async #markRead(ids) {
      const token = await this.getAccessToken?.().catch(() => undefined);
      if (!token) return;
      await fetch(`${this.getAttribute("endpoint") ?? ""}/api/inbox/read`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ ids }),
      }).catch(() => undefined);
      this.#refreshInbox();
    }

    attributeChangedCallback(name) {
      this.titleEl.textContent = this.getAttribute("heading") || "Shopping assistant";
      // The host may set these after the element upgrades: refresh the welcome until a conversation starts.
      if ((name === "greeting" || name === "suggestions") && this.welcomeEl && this.log.lastElementChild === this.welcomeEl.at(-1)) {
        this.welcomeEl.forEach((n) => n.remove());
        this.#welcome();
      }
    }

    toggle(open) {
      this.toggleAttribute("open", open);
      if (open) {
        this.input.focus();
        this.#refreshInbox();
        this.#resumeHandsFree();
      } else this.#stopVoice();
    }

    reset() {
      this.#stopVoice();
      this.voiceMode = false;
      this.sessionId = undefined;
      this.#save();
      this.log.replaceChildren();
      this.#welcome();
    }

    async send(text) {
      text = text.trim();
      if (!text || this.busy) return;
      this.input.value = "";
      this.#hush();
      await this.#exchange("/api/chat", text, async () => {
        const cartId = (await this.getCartId?.()) ?? this.cartId;
        return { message: text, ...(cartId ? { cartId } : {}), ...(this.voiceMode ? { voice: true } : {}) };
      });
    }

    /** Confirm or Cancel on a confirmation card: the service acts, not the model. */
    async #respond(id, decision, label) {
      if (this.busy) return false;
      await this.#exchange("/api/confirm", label, async () => ({ confirmationId: id, decision }));
      return true;
    }

    /** One request to the service, streamed into a new assistant turn. */
    async #exchange(path, userText, payload) {
      this.busy = true;
      this.sendBtn.disabled = true;
      this.log.querySelector(".suggestions")?.remove();
      this.log.append(el("div", { className: "msg user" }, userText));
      const turn = el("div", { className: "msg assistant" });
      const status = el("div", { className: "status" }, "Thinking");
      turn.append(status);
      this.log.append(turn);
      this.#scroll();

      let textNode = null;
      let textBuf = "";
      // Voice: read each finished sentence while the reply is still streaming.
      const talk = this.voiceMode || this.handsFree;
      let spokenText = "";
      let saidAny = false;
      const say = (t) => {
        if (talk && t) {
          saidAny = true;
          this.#say(t);
        }
      };
      const flushSpeech = (all) => {
        const m = all ? /[\s\S]+/.exec(spokenText) : /^[\s\S]*[.!?](?=\s)/.exec(spokenText);
        if (!m) return;
        spokenText = spokenText.slice(m[0].length);
        say(speechOf(m[0]));
      };
      const running = new Map();
      const slots = new Map();
      const setStatus = () => {
        const label = [...running.values()].at(-1);
        status.textContent = label ? `${label}…` : "Thinking";
      };

      const handle = (ev) => {
        switch (ev.type) {
          case "session":
            this.sessionId = ev.sessionId;
            this.#save();
            break;
          case "text":
            if (!textNode) {
              textNode = el("div", { className: "text" });
              textBuf = "";
              turn.insertBefore(textNode, status);
            }
            textBuf += ev.delta;
            spokenText += ev.delta;
            if (talk) flushSpeech(false);
            textNode.innerHTML = renderMarkdown(textBuf);
            break;
          case "tool":
            if (ev.status === "start") {
              running.set(ev.name, TOOL_LABELS[ev.name] ?? "Working");
              // Voice: say what it's doing right away, so a slow answer isn't silence.
              if (!saidAny && !spokenText) say(`${TOOL_LABELS[ev.name] ?? "One moment"}.`);
            }
            else running.delete(ev.name);
            setStatus();
            break;
          case "ui": {
            flushSpeech(true);
            if (ev.block.type === "confirm") say(this.#confirmSpeech(ev.block));
            const node = this.#renderBlock(ev.block);
            // A refined search replaces the earlier result list in this turn
            // instead of stacking up intermediate lists.
            const prev = ev.block.slot && slots.get(ev.block.slot);
            if (prev) prev.replaceWith(node);
            else {
              turn.insertBefore(node, status);
              textNode = null; // later prose starts a new paragraph below the block
            }
            if (ev.block.slot) slots.set(ev.block.slot, node);
            break;
          }
          case "cart_changed":
            // Only a guest cart guid is kept: a signed-in cart is found from the token,
            // and after sign-in the guest cart has been merged into it.
            this.cartId = ev.userId === "anonymous" ? ev.cartId : undefined;
            this.#saveCart();
            this.dispatchEvent(new CustomEvent("agent-cart-changed", {
              detail: { userId: ev.userId, cartId: ev.cartId, totalUnits: ev.totalUnits }, bubbles: true, composed: true,
            }));
            break;
          case "notice":
            turn.insertBefore(el("div", { className: `notice ${ev.level}` }, ev.text), status);
            break;
          case "error":
            turn.insertBefore(el("div", { className: "notice error" }, ev.message), status);
            say(ev.message);
            break;
        }
        this.#scroll();
      };

      try {
        const headers = { "content-type": "application/json" };
        const token = await this.getAccessToken?.();
        if (token) headers.authorization = `Bearer ${token}`;
        const res = await fetch(`${this.getAttribute("endpoint") ?? ""}${path}`, {
          method: "POST",
          headers,
          body: JSON.stringify({ sessionId: this.sessionId, ...(await payload()) }),
        });
        if (!res.ok || !res.body) {
          const reason = await res.json().then((b) => b?.error).catch(() => undefined);
          throw Object.assign(new Error(`HTTP ${res.status}`), { shopperMessage: res.status === 409 ? "Please wait for the current reply to finish." : reason });
        }
        const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
        let buf = "";
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += value;
          let idx;
          while ((idx = buf.indexOf("\n\n")) >= 0) {
            const frame = buf.slice(0, idx);
            buf = buf.slice(idx + 2);
            for (const line of frame.split("\n")) {
              if (line.startsWith("data: ")) handle(JSON.parse(line.slice(6)));
            }
          }
        }
      } catch (err) {
        handle({ type: "error", message: err?.shopperMessage ?? "Couldn't reach the assistant. Please try again." });
        console.error("[occ-agent-panel]", err);
      } finally {
        status.remove();
        this.busy = false;
        this.sendBtn.disabled = false;
        this.input.focus();
        flushSpeech(true);
        this.typingPause = false;
        // Hands-free listens again once the queued sentences are spoken (or now, if there were none).
        if (!saidAny || !this.speaking) this.#resumeHandsFree();
      }
    }

    // ---- Voice -------------------------------------------------------------------------------

    /**
     * Speech language: voice-lang, else the browser's own (e.g. en-IN, which recognises an Indian
     * English accent far better than a bare "en") when it's the page's language, else the page's.
     */
    #voiceLang() {
      const page = document.documentElement.lang || "en-US";
      const browser = navigator.language || "";
      return this.getAttribute("voice-lang") || (browser.split("-")[0] === page.split("-")[0] ? browser : page);
    }

    /** Mic button: start listening (stops any reading-aloud first), or stop and send. */
    #toggleListening() {
      if (this.recognition) {
        this.recognition.stop();
        return;
      }
      this.#startListening();
    }

    #startListening() {
      if (!Recognition || this.busy || this.recognition) return;
      this.#hush();
      const rec = new Recognition();
      rec.lang = this.#voiceLang();
      rec.interimResults = true;
      rec.continuous = false;
      rec.maxAlternatives = 5;
      let finalText = "";
      let confidence = 1;
      // Send soon after the words stop changing, instead of waiting for the browser's own end of speech.
      let quiet;
      rec.onresult = (e) => {
        clearTimeout(quiet);
        let interim = "";
        finalText = "";
        for (const r of e.results) {
          if (!r.isFinal) { interim += r[0].transcript; continue; }
          const best = this.#bestAlternative(r);
          finalText += best.transcript;
          confidence = Math.min(confidence, best.confidence);
        }
        this.input.value = (finalText + interim).trim();
        if (this.input.value) quiet = setTimeout(() => rec.stop(), END_OF_SPEECH_MS);
      };
      let failed = false;
      rec.onerror = (e) => {
        if (e.error === "no-speech" || e.error === "aborted") return;
        failed = true;
        const blocked = e.error === "not-allowed" || e.error === "service-not-allowed";
        // Hands-free gives up when the mic is blocked or speech keeps failing (offline, say).
        if (blocked || ++this.listenFailures >= 3) this.#setHandsFree(false);
        const why = blocked
          ? "The microphone is blocked. Allow it for this site in the browser's address bar, then try again."
          : "Couldn't hear that. Please try again, or type your question.";
        this.log.append(el("div", { className: "msg assistant" }, el("div", { className: "notice error" }, why)));
        this.#scroll();
      };
      rec.onend = () => {
        clearTimeout(quiet);
        this.recognition = undefined;
        this.micBtn.classList.remove("listening");
        this.micBtn.setAttribute("aria-label", "Speak your question");
        if (!failed) this.listenFailures = 0;
        const text = (finalText || (this.typingPause ? "" : this.input.value)).trim();
        if (!text || this.typingPause) {
          // Silence (or the shopper started typing): in hands-free, just listen again.
          if (!this.typingPause) setTimeout(() => this.#resumeHandsFree(), failed ? 1500 : 250);
          return;
        }
        if (this.handsFree && STOP_LISTENING.test(text)) {
          this.input.value = "";
          this.#setHandsFree(false);
          this.#speak("Okay, I've stopped listening.");
          return;
        }
        // Not sure what was said (Chrome reports 0 when it gives no score).
        if (finalText && confidence > 0 && confidence < LOW_CONFIDENCE && this.handsFree) {
          this.input.value = "";
          this.#speak("Sorry, I didn't catch that. Please say it again.");
          return;
        }
        if (finalText && confidence > 0 && confidence < LOW_CONFIDENCE) {
          this.input.value = text;
          this.input.focus();
          this.log.append(el("div", { className: "msg assistant" }, el("div", { className: "text" }, "Did I hear that right? Edit it or press Send.")));
          this.#scroll();
          return;
        }
        this.#voiceSubmit(text);
      };
      this.recognition = rec;
      this.micBtn.classList.add("listening");
      this.micBtn.setAttribute("aria-label", "Stop listening");
      try {
        rec.start();
      } catch {
        rec.onend();
      }
    }

    /**
     * Of the recogniser's guesses, the most likely one, unless a slightly less likely one is a
     * go-ahead while a card waits, or sounds like a store request ("order", "cart", "checkout"...).
     */
    #bestAlternative(result) {
      const alts = [...Array(result.length).keys()].map((i) => ({ transcript: result[i].transcript.trim(), confidence: result[i].confidence ?? 0 }));
      const top = alts[0];
      const near = alts.filter((a) => a.confidence === 0 || top.confidence === 0 || a.confidence >= top.confidence - 0.25);
      if (this.#openConfirmCard()) {
        const yes = near.find((a) => SPOKEN_YES.test(a.transcript));
        if (yes) return yes;
      }
      if (STORE_WORDS.test(top.transcript)) return top;
      return near.find((a) => STORE_WORDS.test(a.transcript)) ?? top;
    }

    /** A spoken message: answered here when it's a go-ahead for an open confirmation card. */
    #voiceSubmit(text) {
      this.voiceMode = true;
      if (SPOKEN_YES.test(text) && this.#openConfirmCard()) {
        this.input.value = "";
        const say = "To go ahead, tap Confirm on the card. I can't confirm it by voice.";
        this.log.append(el("div", { className: "msg user" }, text), el("div", { className: "msg assistant" }, el("div", { className: "text" }, say)));
        this.#scroll();
        this.#speak(say);
        return;
      }
      this.send(text);
    }

    /** An unanswered, unexpired confirmation card in the conversation. */
    #openConfirmCard() {
      return [...this.log.querySelectorAll(".cart.confirm .actions button.primary")].some((b) => !b.disabled);
    }

    #confirmSpeech(block) {
      const total = block.totals.find((t) => t.label === "Total") ?? block.totals.at(-1);
      const button = (block.confirmLabel || "Confirm").split("·")[0].trim(); // "Place order · $155.87" -> "Place order"
      return `${block.title}${total ? ` ${total.label}: ${total.value}.` : ""} To go ahead, tap ${button} on the card.`;
    }

    /** Says this instead of anything still queued. */
    #speak(text) {
      this.#hush();
      if (!text || !window.speechSynthesis) {
        this.#resumeHandsFree();
        return;
      }
      this.#say(text);
    }

    /** Queues a sentence after any already being said; hands-free listens once the queue is empty. */
    #say(text) {
      const synth = window.speechSynthesis;
      if (!synth || !text) return;
      const gen = this.speechGen;
      const u = new SpeechSynthesisUtterance(text);
      u.lang = this.#voiceLang();
      this.pendingSpeech = (this.pendingSpeech ?? 0) + 1;
      this.speaking = true;
      u.onstart = () => this.micBtn.classList.add("speaking");
      u.onend = u.onerror = () => {
        if (gen !== this.speechGen) return; // hushed since: its end means nothing now
        this.pendingSpeech -= 1;
        if (this.pendingSpeech > 0) return;
        this.speaking = false;
        this.micBtn.classList.remove("speaking");
        this.#resumeHandsFree(); // listen only once it has finished talking
      };
      synth.speak(u);
    }

    /** Stops reading aloud without its end handlers starting to listen again. */
    #hush() {
      this.speechGen = (this.speechGen ?? 0) + 1;
      this.pendingSpeech = 0;
      this.speaking = false;
      this.micBtn.classList.remove("speaking");
      window.speechSynthesis?.cancel();
    }

    /** Hands-free: listen again when the panel is open and idle (not busy, listening or speaking). */
    #resumeHandsFree() {
      if (!this.handsFree || !this.hasAttribute("open") || this.busy || this.recognition || this.speaking || this.typingPause) return;
      this.voiceMode = true;
      this.#startListening();
    }

    #setHandsFree(on) {
      this.handsFree = Boolean(on) && Boolean(Recognition);
      this.handsFreeBtn.setAttribute("aria-pressed", String(this.handsFree));
      this.listenFailures = 0;
      try {
        if (this.handsFree) localStorage.setItem(HANDS_FREE_KEY, "1");
        else localStorage.removeItem(HANDS_FREE_KEY);
      } catch {
        // storage blocked: hands-free just isn't remembered
      }
      if (this.handsFree) this.#resumeHandsFree();
      else this.recognition?.abort();
    }

    #loadHandsFree() {
      try {
        return localStorage.getItem(HANDS_FREE_KEY) === "1";
      } catch {
        return false;
      }
    }

    #stopVoice() {
      const rec = this.recognition;
      this.recognition = undefined;
      rec?.abort();
      this.#hush();
      this.micBtn?.classList.remove("listening");
    }

    #welcome() {
      const custom = (this.getAttribute("suggestions") ?? "").split("|").map((s) => s.trim()).filter(Boolean);
      const suggestions = custom.length ? custom.slice(0, 6) : SUGGESTIONS;
      this.welcomeEl = [
        el("div", { className: "msg assistant" }, el("div", { className: "text" }, this.getAttribute("greeting") || DEFAULT_GREETING)),
        el("div", { className: "suggestions" }, suggestions.map((s) => el("button", { onclick: () => this.send(s) }, s))),
      ];
      this.log.append(...this.welcomeEl);
    }

    #renderBlock(block) {
      switch (block.type) {
        case "product_list":
          return el("div", {},
            block.title ? el("div", { className: "block-title" }, block.title) : null,
            el("div", { className: "cards" }, block.products.map((p) => this.#card(p))));
        case "product_detail":
          return el("div", { className: "detail" },
            this.#card(block.product),
            el("dl", {}, block.specs.flatMap((s) => [el("dt", {}, s.name), el("dd", {}, s.value)])));
        case "comparison":
          return el("div", { className: "table-wrap" },
            el("table", {},
              el("thead", {}, el("tr", {}, el("th", {}, ""),
                block.products.map((p) => el("th", {}, el("button", { onclick: () => this.#select(p.code, p.name) }, p.name))))),
              el("tbody", {}, block.rows.map((r) =>
                el("tr", {}, el("th", { scope: "row" }, r.attribute), r.values.map((v) => el("td", {}, v)))))));
        case "stores":
          return el("div", {},
            block.title ? el("div", { className: "block-title" }, block.title) : null,
            el("ul", { className: "stores" }, block.stores.map((s) =>
              el("li", {},
                el("div", {}, el("div", {}, s.name), el("div", { className: "meta" }, [s.address, s.distance].filter(Boolean).join(" · "))),
                s.stockStatus ? el("span", { className: `pill ${s.stockStatus}` },
                  STOCK_LABELS[s.stockStatus] ?? s.stockStatus, s.stockLevel != null ? ` (${s.stockLevel})` : "") : null))));
        case "cart":
          return el("div", {},
            el("div", { className: "block-title" }, block.title),
            el("div", { className: "cart" },
              block.entries.length ? null : el("div", { className: "empty" }, "Your cart is empty."),
              block.entries.map((e) =>
                el("div", { className: `line${e.changed ? " changed" : ""}` },
                  this.#thumb(e.product.image),
                  el("div", {},
                    el("button", { type: "button", onclick: () => this.#select(e.product.code, e.product.name) }, e.product.name),
                    el("div", { className: "qty" }, `Qty ${e.quantity}${e.unitPrice ? ` × ${e.unitPrice}` : ""}`)),
                  el("span", { className: "amount" }, e.total ?? ""))),
              el("div", { className: "totals" },
                block.subtotal ? [el("span", {}, "Subtotal"), el("span", {}, block.subtotal)] : null,
                block.discounts ? [el("span", {}, "Discounts"), el("span", {}, `−${block.discounts}`)] : null,
                block.total ? [el("span", { className: "grand" }, "Total"), el("span", { className: "grand" }, block.total)] : null),
              block.promotions.map((p) => el("div", { className: "promo applied" }, `✓ ${p}`)),
              block.potentialPromotions.map((p) => el("div", { className: "promo" }, p))));
        case "confirm":
          return this.#confirmCard(block);
        case "order":
          return el("div", {},
            el("div", { className: "block-title" }, block.title),
            el("div", { className: "cart order" },
              el("div", { className: "meta-row" }, [block.status, block.placed && `Placed ${block.placed}`].filter(Boolean).join(" · ")),
              block.lines.map((l) =>
                el("div", { className: "line" },
                  this.#thumb(l.product.image),
                  el("div", {},
                    el("button", { type: "button", onclick: () => this.#select(l.product.code, l.product.name) }, l.product.name),
                    el("div", { className: "qty" }, `Qty ${l.quantity}`)),
                  el("span", { className: "amount" }, l.total ?? ""))),
              el("div", { className: "totals" },
                block.details.map((d) => [el("span", { className: "label" }, d.label), el("span", {}, d.value)]),
                block.total ? [el("span", { className: "grand" }, "Total"), el("span", { className: "grand" }, block.total)] : null)));
        case "orders":
          return el("div", {},
            el("div", { className: "block-title" }, block.title),
            el("div", { className: "cart" },
              block.orders.map((o) =>
                el("button", { className: "order-row", type: "button", onclick: () => this.send(`Show order ${o.code}`) },
                  el("span", {}, el("strong", {}, o.code), el("span", { className: "qty" }, [o.placed, o.status].filter(Boolean).join(" · "))),
                  el("span", { className: "amount" }, o.total ?? "")))));
        case "returns":
          return el("div", {},
            el("div", { className: "block-title" }, block.title),
            el("div", { className: "cart" },
              block.returns.map((r) =>
                el("div", { className: "care" },
                  el("div", { className: "meta-row" },
                    el("strong", {}, `Return ${r.rma}`),
                    " ",
                    [r.order && `order ${r.order}`, r.status, r.created].filter(Boolean).join(" · ")),
                  r.lines.map((l) =>
                    el("div", { className: "line text-only" },
                      el("div", {}, el("div", {}, l.name), el("div", { className: "qty" }, `Qty ${l.quantity}`)),
                      el("span", { className: "amount" }, l.refund ?? ""))),
                  r.total ? el("div", { className: "totals" }, el("span", { className: "grand" }, "Refund"), el("span", { className: "grand" }, r.total)) : null))));
        case "quote":
          return el("div", {},
            el("div", { className: "block-title" }, block.title),
            el("div", { className: "cart care" },
              el("div", { className: "meta-row" }, [block.status, block.expires && `valid until ${block.expires}`].filter(Boolean).join(" · ")),
              block.lines.map((l) =>
                el("div", { className: "line text-only" },
                  el("div", {}, el("div", {}, l.name), el("div", { className: "qty" }, `Qty ${l.quantity}`)),
                  el("span", { className: "amount" }, l.total ?? ""))),
              el("div", { className: "totals" },
                block.previousTotal ? [el("span", { className: "label" }, "Previous estimate"), el("span", {}, block.previousTotal)] : null,
                block.total ? [el("span", { className: "grand" }, "Total"), el("span", { className: "grand" }, block.total)] : null),
              // Comments are written by people: always inserted as text, never as HTML.
              block.comments.map((c) =>
                el("div", { className: `msg${c.fromSeller ? " store" : ""}` },
                  el("div", { className: "qty" }, c.fromSeller ? (c.author ? `Seller · ${c.author}` : "Seller") : "You"),
                  el("div", {}, c.text)))));
        case "approvals":
          return el("div", {},
            el("div", { className: "block-title" }, block.title),
            el("div", { className: "cart" },
              block.items.map((a) =>
                el("button", { className: "order-row", type: "button", onclick: () => this.send(`Show approval ${a.code} for order ${a.order}`) },
                  el("span", {}, el("strong", {}, a.order), el("span", { className: "qty" }, [a.buyer, a.placed].filter(Boolean).join(" · "))),
                  el("span", { className: "amount" }, a.total ?? "")))));
        case "approval":
          return el("div", {},
            el("div", { className: "block-title" }, block.title),
            el("div", { className: "cart care" },
              el("div", { className: "meta-row" }, [block.buyer, block.status].filter(Boolean).join(" · ")),
              block.reasons.length ? el("div", { className: "promo" }, `Needs approval for: ${block.reasons.join("; ")}`) : null,
              block.lines.map((l) =>
                el("div", { className: "line text-only" },
                  el("div", {}, el("div", {}, l.name), el("div", { className: "qty" }, `Qty ${l.quantity}`)),
                  el("span", { className: "amount" }, l.total ?? ""))),
              el("div", { className: "totals" },
                block.details.map((d) => [el("span", { className: "label" }, d.label), el("span", {}, d.value)]),
                block.total ? [el("span", { className: "grand" }, "Total"), el("span", { className: "grand" }, block.total)] : null)));
        case "budgets":
          return el("div", {},
            el("div", { className: "block-title" }, block.title),
            el("div", { className: "cart" },
              block.items.map((b) =>
                el("div", { className: "care" },
                  el("div", { className: "order-row budget-row" },
                    el("strong", {}, b.costCenter),
                    el("span", { className: `amount${b.over ? " over" : ""}` }, b.noBudget ? "No budget set" : b.over ? `${b.overBy} over` : `${b.remaining} left`)),
                  b.noBudget ? null : el("div", { className: "budget-bar", role: "img", "aria-label": `${b.usedPercent}% of the budget used` },
                    el("span", { style: `width:${b.usedPercent}%`, className: b.over ? "over" : "" })),
                  b.noBudget ? null : el("div", { className: "qty" }, [`${b.spent} spent of ${b.budget}`, b.period].filter(Boolean).join(" · "))))));
        case "replenishments":
          return el("div", {},
            el("div", { className: "block-title" }, block.title),
            el("div", { className: "cart" },
              block.items.map((r) =>
                el("div", { className: "order-row" },
                  el("span", {}, el("strong", {}, r.code),
                    el("span", { className: "qty" }, [r.schedule, r.active ? (r.next && `next ${r.next}`) : "stopped"].filter(Boolean).join(" · "))),
                  el("span", { className: "amount" }, r.total ?? "")))));
        case "tickets":
          return el("div", {},
            el("div", { className: "block-title" }, block.title),
            el("div", { className: "cart" },
              block.tickets.map((t) =>
                el("button", { className: "order-row", type: "button", onclick: () => this.send(`Show ticket ${t.id}`) },
                  el("span", {}, el("strong", {}, t.subject), el("span", { className: "qty" }, [`#${t.id}`, t.order && `order ${t.order}`, t.updated].filter(Boolean).join(" · "))),
                  el("span", { className: "amount" }, t.status ?? "")))));
        case "ticket":
          return el("div", {},
            el("div", { className: "block-title" }, block.title),
            el("div", { className: "cart care" },
              el("div", { className: "meta-row" }, el("strong", {}, block.subject), " ", [block.status, block.category, block.order && `order ${block.order}`].filter(Boolean).join(" · ")),
              // Ticket text is written by people: always inserted as text, never as HTML.
              block.messages.map((m) =>
                el("div", { className: `msg${m.fromStore ? " store" : ""}` },
                  el("div", { className: "qty" }, [m.fromStore ? "Customer service" : "You", m.at].filter(Boolean).join(" · ")),
                  el("div", {}, m.text)))));
        default:
          return el("div");
      }
    }

    /**
     * A commit action waiting for the shopper. The figures come from the store;
     * nothing happens until Confirm, and each card can be answered once.
     */
    #confirmCard(block) {
      const state = el("div", { className: "confirm-state" });
      const expired = () => Date.now() > Date.parse(block.expiresAt);
      const confirmBtn = el("button", { type: "button", className: "primary" }, block.confirmLabel);
      const cancelBtn = el("button", { type: "button" }, "Cancel");
      const settle = (text) => {
        confirmBtn.disabled = true;
        cancelBtn.disabled = true;
        state.textContent = text;
      };
      const answer = async (decision) => {
        if (expired()) return settle("This confirmation has expired. Ask the assistant again.");
        settle(decision === "confirm" ? "Confirmed" : "Cancelled");
        const sent = await this.#respond(block.id, decision, decision === "confirm" ? block.confirmLabel : "Cancel");
        if (!sent) {
          confirmBtn.disabled = false;
          cancelBtn.disabled = false;
          state.textContent = "Wait for the current reply to finish, then try again.";
        }
      };
      confirmBtn.addEventListener("click", () => answer("confirm"));
      cancelBtn.addEventListener("click", () => answer("cancel"));
      if (expired()) settle("This confirmation has expired.");
      return el("div", {},
        el("div", { className: "block-title" }, block.title),
        el("div", { className: "cart confirm" },
          block.lines.map((l) =>
            el("div", { className: "line text-only" },
              el("div", {}, el("div", {}, l.name), el("div", { className: "qty" }, `Qty ${l.quantity}`)),
              el("span", { className: "amount" }, l.total ?? ""))),
          el("div", { className: "totals" },
            block.details.map((d) => [el("span", { className: "label" }, d.label), el("span", {}, d.value)])),
          el("div", { className: "totals" },
            block.totals.map((t) => {
              const grand = t.label === "Total" ? "grand" : "";
              return [el("span", { className: grand }, t.label), el("span", { className: grand }, t.value)];
            })),
          block.notice ? el("div", { className: "promo" }, block.notice) : null,
          el("div", { className: "actions" }, confirmBtn, cancelBtn),
          state));
    }

    #card(p) {
      const meta = [STOCK_LABELS[p.stockStatus] ?? p.stockStatus, p.rating ? `★ ${p.rating.toFixed(1)}` : null].filter(Boolean).join(" · ");
      return el("button", { className: "card", type: "button", title: p.name, onclick: () => this.#select(p.code, p.name) },
        this.#thumb(p.image),
        el("span", { className: "name" }, p.name),
        p.price ? el("span", { className: "price" }, p.price) : null,
        meta ? el("span", { className: "meta" }, meta) : null);
    }

    /** Product image, or a "no image" placeholder when the catalog has none or it fails to load. */
    #thumb(src) {
      const placeholder = () => {
        const ph = el("div", { className: "ph", title: "No image available" });
        ph.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2"/><circle cx="9" cy="10" r="1.6"/><path d="M21 16l-5-5-8 8"/></svg>';
        return ph;
      };
      if (!src) return placeholder();
      const img = el("img", { src, alt: "", loading: "lazy" });
      img.addEventListener("error", () => img.replaceWith(placeholder()), { once: true });
      return img;
    }

    #select(code, name) {
      const ev = new CustomEvent("agent-product-select", { detail: { code, ...(name ? { name } : {}) }, bubbles: true, composed: true, cancelable: true });
      if (this.dispatchEvent(ev)) {
        const tpl = this.getAttribute("product-path") || "/product/{code}";
        window.location.assign(tpl.replace("{code}", encodeURIComponent(code)));
      }
    }

    #scroll() {
      this.log.scrollTop = this.log.scrollHeight;
    }

    #load() {
      try {
        return sessionStorage.getItem(SESSION_KEY) ?? undefined;
      } catch {
        return undefined;
      }
    }

    #loadCart() {
      try {
        return localStorage.getItem(CART_KEY) ?? undefined;
      } catch {
        return undefined;
      }
    }

    #saveCart() {
      try {
        if (this.cartId) localStorage.setItem(CART_KEY, this.cartId);
        else localStorage.removeItem(CART_KEY);
      } catch {
        /* storage unavailable: the cart id lasts for this page view */
      }
    }

    #save() {
      try {
        if (this.sessionId) sessionStorage.setItem(SESSION_KEY, this.sessionId);
        else sessionStorage.removeItem(SESSION_KEY);
      } catch {
        /* storage unavailable: session lasts for this page view */
      }
    }
  }

  if (!customElements.get("occ-agent-panel")) customElements.define("occ-agent-panel", OccAgentPanel);
})();
