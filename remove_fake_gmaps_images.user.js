// ==UserScript==
// @name         Google Maps: hide business & third-party photos
// @namespace    local.gmaps.hide-promo-photos
// @version      0.5.3
// @description  Independently fades or hides external and business-uploaded Google Maps photos, using hspqX metadata and By owner fallbacks.
// @match        https://www.google.com/maps/*
// @match        https://maps.google.com/*
// @grant        none
// @run-at       document-start
// @inject-into  page
// ==/UserScript==

// ============================================================================
// GOOGLE MAPS PHOTO FILTER — DEVELOPER / USER GUIDE
// ============================================================================
//
// PURPOSE
// -------
// This userscript independently fades or hides two kinds of Google Maps photos:
//   1. External / third-party photos, such as delivery-platform imagery.
//   2. Photos uploaded or supplied by the business itself.
//
// It is deliberately designed not to blanket-filter every photo served from
// Google's image CDN. Google uses overlapping URL formats for customer photos
// and business/third-party photos, so the script combines several signals:
// source metadata observed in Maps' hspqX batch response, image URL patterns,
// and a fallback list learned from the gallery's "By owner" category.
//
// HOW TO USE THIS FILE
// --------------------
// Install the complete file in Violentmonkey (or another compatible userscript
// manager). To change behavior, edit only the settings in the section below,
// save the script, and reload the Google Maps page. The script runs at
// document-start because it needs to observe the initial photo metadata request.
//
// IMPORTANT IMPLEMENTATION NOTES
// -------------------------------
// * This script hooks XMLHttpRequest and fetch so it can inspect the relevant
//   hspqX response before/while Maps builds the photo gallery.
// * hspqX is an undocumented Google Maps internal RPC. Its response structure
//   can change without notice; parsing is defensive but cannot be guaranteed.
// * Learned identifiers and source labels are cached in this browser's
//   localStorage. They are not uploaded by this script to an external service.
// * The script modifies gallery tile styles and, when hiding tiles, can
//   reposition the remaining tiles to close visual gaps.
// * Comments describe the observed/current Maps implementation, not a public
//   Google API contract. Google may change selectors, response fields, or UI.
//
// FILTERING OVERVIEW
// ------------------
// A tile is first matched to its Google image ID. The ID is looked up in the
// source metadata cache. Business-uploaded photos are identified either by a
// cached bizbuilder source marker or by having been seen in the "By owner" tab.
// External photos are identified by the gps-proxy URL kind or a trusted-food
// source marker. The selected action for that category is then applied.
//
// A faded tile remains in the gallery and can still be opened. A hidden tile is
// removed from layout with display:none; REPACK optionally lays out the visible
// tiles again. The two categories are independent and use separate settings.
//
// ============================================================================
(() => {
  'use strict';

  // ---------- Settings ----------
  // ACTION SETTINGS
  // ----------------
  // EXTERNAL_PHOTO_ACTION affects the external-photo match rules in
  // reasonForPhoto(). Typical examples include /gps-proxy/ images (often used
  // for delivery-platform or other syndicated imagery) and the configured
  // casanova:TRUSTED_FOOD source marker.
  // BUSINESS_PHOTO_ACTION affects business-upload matches: IDs learned from the
  // "By owner" tab and source records marked bizbuilder / bizbuilder:....
  //
  // Valid values are the literal strings 'fade' and 'hide'. Keep the spelling
  // lowercase. The settings are intentionally independent; changing one does
  // not change the action applied to the other category.
  //
  // FADE_OPACITY is used only when the applicable category action is 'fade'.
  // CSS opacity ranges from 0 (invisible) to 1 (fully opaque). For example,
  // 0.25 leaves a tile faintly visible; 0.5 makes it half opaque.
  //
  // Example combinations:
  //   external='fade', business='hide'  -> fade external, hide business photos
  //   external='hide', business='fade'  -> hide external, fade business photos
  //   both='fade'                       -> show both categories faintly
  //   both='hide'                       -> hide both categories
  // ---------- Settings ----------
  // Choose 'fade' or 'hide' independently for each photo category.
  const EXTERNAL_PHOTO_ACTION = 'fade'; // gps-proxy (e.g. DoorDash/Grubhub) and casanova:TRUSTED_FOOD.
  const BUSINESS_PHOTO_ACTION = 'fade'; // bizbuilder uploads and photos collected from the 'By owner' tab.
  const FADE_OPACITY = 0.25;

  // AUTO_HARVEST_OWNER enables the fallback learning pass. When a business is
  // opened, the script can temporarily select its "By owner" tab, collect the
  // image IDs shown there, and return to the previously selected category.
  // This helps identify owner uploads even when hspqX source metadata is absent.
  //
  // REHARVEST_DAYS controls how long a business's successful harvest is trusted
  // before the script attempts to learn that business's owner-photo IDs again.
  // A shorter interval refreshes the list more often; a longer one reduces UI
  // tab switching. The cached IDs themselves are retained separately.
  //
  // REPACK controls whether hidden tiles are repositioned to close the gaps
  // left by display:none. It has no effect on faded tiles.
  const AUTO_HARVEST_OWNER = true;     // Keep the existing By owner fallback.
  const REHARVEST_DAYS = 14;
  const REPACK = true;

  // SOURCE-FAMILY SWITCHES
  // ----------------------
  // These booleans enable/disable recognition of specific source families
  // inside their respective category. They are separate from the action
  // settings above: the action chooses fade vs hide; these flags decide whether
  // a source marker is considered a match at all.
  // HIDE_BIZBUILDER applies to bare 'bizbuilder' and 'bizbuilder:...' markers.
  // HIDE_TRUSTED_FOOD applies to 'casanova:TRUSTED_FOOD...' markers.
  // Despite the historical HIDE_ prefix, a matched photo is faded or hidden
  // according to its category's *_PHOTO_ACTION setting.
  const HIDE_BIZBUILDER = true;
  const HIDE_TRUSTED_FOOD = true;

  const TILE_SEL = 'a[data-photo-index]';
  const OWNER_IDS_KEY = 'gmapsPromoPhotos.ownerIds';
  const HARVESTED_KEY = 'gmapsPromoPhotos.harvested';
  const SOURCE_CACHE_KEY = 'gmapsPromoPhotos.photoSources.v1';
  const OWNER_TAB_RE = /^\s*(by|from the) owner\s*$/i;
  const GUARD_ATTR = 'data-promo-guard';
  const GUARD_MAX_MS = 6000;
  const GAP = 4;

  // DOM / CACHE CONSTANTS
  // --------------------
  // TILE_SEL targets photo-gallery anchors. Google currently exposes each tile
  // as an <a> element with a data-photo-index attribute; this is an internal UI
  // detail and may need updating if Maps changes its markup.
  // OWNER_IDS_KEY stores learned owner image IDs; HARVESTED_KEY stores the time
  // each place was last successfully checked; SOURCE_CACHE_KEY stores image-ID
  // to source-marker metadata learned from hspqX responses.
  // OWNER_TAB_RE recognizes the localized-ish English labels currently used by
  // Maps for the owner category ("By owner" / "From the owner").
  // GUARD_ATTR temporarily marks the gallery panel while filtering/harvesting.
  // GUARD_MAX_MS is a fail-safe so the panel cannot remain covered indefinitely.
  // GAP is the vertical spacing used by the two-column repacking layout.

  // The guard is needed only if at least one category is configured to be hidden.
  // It temporarily makes the gallery panel invisible while its initial tiles are
  // classified, preventing a flash of unfiltered photos. Fade-only mode does not
  // need this concealment step.
  const GUARD_ENABLED = EXTERNAL_PHOTO_ACTION === 'hide' || BUSINESS_PHOTO_ACTION === 'hide';

  // ---------- Storage ----------
  // All persistence is local to this Google Maps origin/browser profile.
  // readJSON tolerates missing, malformed, or inaccessible values by returning
  // the supplied fallback. writeJSON deliberately swallows storage errors so a
  // full/blocked localStorage does not stop the gallery from rendering.
  // ---------- Storage ----------
  const readJSON = (k, fallback) => {
    try { return JSON.parse(localStorage.getItem(k)) ?? fallback; }
    catch (_) { return fallback; }
  };
  const writeJSON = (k, v) => {
    try { localStorage.setItem(k, JSON.stringify(v)); }
    catch (_) { /* Storage may be unavailable or full. */ }
  };

  const ownerIds = new Set(readJSON(OWNER_IDS_KEY, []));
  const saveOwnerIds = () => writeJSON(OWNER_IDS_KEY, [...ownerIds].slice(-5000));

  // ---------- Place and photo helpers ----------
  // placeKey tries to derive a stable Maps place identifier from the current
  // URL. It is used to avoid repeatedly harvesting the same business. The
  // pathname slug is a fallback when the hexadecimal place token is absent.
  //
  // parseUrl extracts two pieces from a Google-hosted image URL:
  //   kind = path segment such as gps-cs-s or gps-proxy
  //   id   = image-specific identifier used to join thumbnail and RPC metadata
  // It intentionally does not classify gps-cs-s as business or external by
  // itself: that URL family is shared by different kinds of photos.
  // photoInfo reads the current tile's thumbnail background image and parses it.
  // getTiles returns the gallery tiles currently in the document.
  // signature builds a compact snapshot of tile indices and image IDs; it helps
  // detect when the gallery changes after selecting a different category.
  // ---------- Place and photo helpers ----------
  function placeKey() {
    const m = location.href.match(/!1s(0x[0-9a-f]+:0x[0-9a-f]+)/i);
    if (m) return m[1];
    const n = location.pathname.match(/\/place\/([^/]+)/);
    return n ? n[1] : '';
  }

  // Maps thumbnail URLs look like:
  // https://lh3.googleusercontent.com/gps-cs-s/<image-id>=w203-h152-k-no
  function parseUrl(s) {
    const m = String(s || '').match(/googleusercontent\.com\/([^/"')]+)\/([^="')]+)=/);
    return m ? { kind: m[1], id: m[2] } : null;
  }

  function photoInfo(tile) {
    const el = tile.querySelector('.aHpZye');
    return parseUrl(el && el.style.backgroundImage);
  }

  const getTiles = () => [...document.querySelectorAll(TILE_SEL)];
  const signature = (tiles) => tiles.map((t) => {
    const info = photoInfo(t);
    return `${t.dataset.photoIndex || ''}:${info ? info.kind + '/' + info.id : '?'}`;
  }).join('|');

  // ---------- hspqX photo-source metadata capture ----------
  // WHY THIS CAPTURE EXISTS
  // -----------------------
  // The image URL alone is not sufficient to distinguish all photo origins.
  // Maps' hspqX RPC response can include a source label alongside the photo
  // record. The script observes that response and stores the source label under
  // the image ID extracted from the record's thumbnail URL.
  //
  // The response format is undocumented and nested. The helpers below walk the
  // batch payload defensively rather than assuming every response has exactly
  // the same outer shape. The numeric record positions are based on observed
  // current responses, with a fallback for an alternate/older field position.
  // ---------- hspqX photo-source metadata capture ----------
  // hspqX batch responses contain photo records. Each record has its thumbnail URL
  // at record[6][0] in the current layout. Accept record[5][0] as a compatibility fallback:
  //   bizbuilder (bare marker), bizbuilder:gmb_onboarding_web
  //   photos:gmm_android_review_post
  //   casanova:TRUSTED_FOOD
  // We map the URL's Google image ID to that source marker.
  // Image IDs are globally unique Google media identifiers, so this cache is global
  // rather than keyed by the current place URL (which can contain stale/alternate IDs).
  const photoSources = new Map(
    Object.entries(readJSON(SOURCE_CACHE_KEY, {}))
  );

  // Persist a bounded cache. The newest observations are kept first so the
  // localStorage value cannot grow without limit as many places are visited.
  function saveSourceCache() {
    if (!photoSources.size) return;
    const bounded = [...photoSources.entries()]
      .sort((a, b) => (b[1]?.seenAt || 0) - (a[1]?.seenAt || 0))
      .slice(0, 10000);
    writeJSON(SOURCE_CACHE_KEY, Object.fromEntries(bounded));
  }

  // Google batchexecute responses may contain JSON embedded in framing text.
  // This scanner finds the matching closing bracket for a JSON array/object,
  // while correctly ignoring bracket characters inside quoted strings and
  // honoring backslash escapes. It returns the exact substring or null.
  function extractBalancedJson(text, start) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < text.length; i++) {
      const ch = text[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === '[' || ch === '{') depth++;
      else if (ch === ']' || ch === '}') {
        depth--;
        if (depth === 0) return text.slice(start, i + 1);
      }
    }
    return null;
  }

  // Recursively locate the batch RPC tuple for hspqX. A typical tuple begins
  // with ['wrb.fr', 'hspqX', ...], but it may be nested inside outer arrays.
  function findHspqEntry(node) {
    if (!Array.isArray(node)) return null;
    if (node[0] === 'wrb.fr' && node[1] === 'hspqX') return node;
    for (const child of node) {
      const found = findHspqEntry(child);
      if (found) return found;
    }
    return null;
  }

  // Collect string values from a nested record so source markers can be found
  // without depending on one exact nested location in every record version.
  function collectStrings(node, out = []) {
    if (typeof node === 'string') out.push(node);
    else if (Array.isArray(node)) {
      for (const child of node) collectStrings(child, out);
    }
    return out;
  }

  // Accept only the source families relevant to this filter. In particular,
  // bizbuilder is valid both as a bare string and with a colon suffix. The
  // photos: family is collected for diagnostics/future compatibility but is
  // not itself treated as business or third-party by reasonForPhoto().
  function findSourceMarker(record) {
    const strings = collectStrings(record);
    return strings.find(s => /^(?:bizbuilder(?::|$)|photos:|casanova:)/i.test(s)) || '';
  }

  // Extract the record's Google image URL. Index 6 is the observed current
  // location; index 5 remains as a compatibility fallback. The host check
  // prevents unrelated strings from being mistaken for image URLs.
  function photoImageUrlFromRecord(node) {
    if (!Array.isArray(node)) return '';
    // Current Maps hspqX records place image data at [6]; retain [5] as a
    // compatibility fallback for alternate/older response shapes.
    for (const index of [6, 5]) {
      const value = node[index]?.[0];
      if (typeof value === 'string' &&
          /(?:googleusercontent\.com|gstatic\.com)/i.test(value)) {
        return value;
      }
    }
    return '';
  }

  // A candidate record must have the observed photo-record shape: array,
  // string photo ID, numeric field, and a recognizable image URL.
  function isPhotoRecord(node) {
    return Array.isArray(node) &&
      typeof node[0] === 'string' &&
      typeof node[1] === 'number' &&
      !!photoImageUrlFromRecord(node);
  }

  // Parse one hspqX response, walk its payload, and add each recognized
  // image-ID/source pair to photoSources. Returns the number of newly processed
  // records (not necessarily the number of unique IDs).
  //
  // The response is treated as untrusted input: parsing failures are caught and
  // logged at debug level rather than interrupting Google Maps' own request.
  function parseHspqXResponse(responseText, requestPlaceKey) {
    try {
      const markerAt = responseText.indexOf('"wrb.fr"');
      if (markerAt < 0) return 0;
      const start = responseText.lastIndexOf('[', markerAt);
      if (start < 0) return 0;
      const outerJson = extractBalancedJson(responseText, start);
      if (!outerJson) return 0;
      const outer = JSON.parse(outerJson);
      const rpcEntry = findHspqEntry(outer);
      if (!rpcEntry || typeof rpcEntry[2] !== 'string') return 0;

      const payload = JSON.parse(rpcEntry[2]);
      let learned = 0;
      const walk = (node) => {
        if (!Array.isArray(node)) return;
        if (isPhotoRecord(node)) {
          const imageUrl = photoImageUrlFromRecord(node);
          const info = parseUrl(imageUrl);
          const source = findSourceMarker(node);
          if (info && source) {
            photoSources.set(info.id, {
              source,
              photoId: node[0],
              imageKind: info.kind,
              seenAt: Date.now(),
              placeKey: requestPlaceKey || placeKey()
            });
            learned++;
          }
          return;
        }
        for (const child of node) walk(child);
      };
      walk(payload);

      if (learned) {
        saveSourceCache();
        const counts = {};
        for (const value of photoSources.values()) {
          counts[value.source] = (counts[value.source] || 0) + 1;
        }
        console.info('[promo-photos] Learned photo-source metadata:', learned, 'new records; cached sources:', counts);
        // The source metadata may arrive after the thumbnails were inserted.
        if (typeof process === 'function') process();
      }
      return learned;
    } catch (err) {
      console.debug('[promo-photos] Could not parse hspqX response:', err);
      return 0;
    }
  }

  // Narrow network interception to batchexecute requests that appear to carry
  // the hspqX RPC, avoiding needless parsing of unrelated Maps traffic.
  function isHspqRequest(url, body) {
    const u = String(url || '');
    const b = typeof body === 'string' ? body : '';
    return u.includes('/data/batchexecute') &&
      (u.includes('rpcids=hspqX') || b.includes('hspqX'));
  }

  // Wrap both XHR and fetch because Maps can use either transport depending on
  // build/version. The original methods are still called with their original
  // arguments and their normal return values; the wrappers only attach a
  // read-only observer for matching responses.
  //
  // XHR: inspect the response after its load event, only when responseText is
  // available. Fetch: clone the response before reading its body, so the page's
  // original consumer can still read the untouched response stream.
  function installNetworkCapture() {
    // XHR capture (Maps commonly uses XMLHttpRequest for batchexecute).
    const xhrOpen = XMLHttpRequest.prototype.open;
    const xhrSend = XMLHttpRequest.prototype.send;

    XMLHttpRequest.prototype.open = function(method, url, ...rest) {
      this.__promoMetaRequest = { method, url: String(url || ''), placeKey: placeKey() };
      return xhrOpen.call(this, method, url, ...rest);
    };

    XMLHttpRequest.prototype.send = function(body) {
      const request = this.__promoMetaRequest;
      if (request && isHspqRequest(request.url, body)) {
        this.addEventListener('load', () => {
          try {
            if (this.responseType && this.responseType !== 'text') return;
            parseHspqXResponse(this.responseText || '', request.placeKey);
          } catch (_) { /* Ignore response types that cannot be read as text. */ }
        }, { once: true });
      }
      return xhrSend.call(this, body);
    };

    // Fetch capture (for Maps builds that use fetch instead of XHR).
    if (typeof window.fetch === 'function') {
      const originalFetch = window.fetch;
      window.fetch = function(input, init) {
        const url = typeof input === 'string' ? input : (input && input.url) || '';
        const body = init?.body;
        const shouldCapture = isHspqRequest(url, body);
        const requestKey = placeKey();
        const result = originalFetch.apply(this, arguments);
        if (shouldCapture && result && typeof result.then === 'function') {
          result.then(response => {
            try {
              response.clone().text().then(text => {
                parseHspqXResponse(text, requestKey);
              }).catch(() => {});
            } catch (_) { /* Ignore non-clonable responses. */ }
          }).catch(() => {});
        }
        return result;
      };
    }
  }

  // Network capture must be installed before the first gallery response arrives.
  // This is why the userscript metadata uses @run-at document-start and
  // @inject-into page.
  // Install the network hooks immediately (document-start) so the first gallery
  // collection response is not missed.
  installNetworkCapture();

  // ---------- Owner-photo harvesting cache ----------
  // Owner IDs are learned per place by briefly visiting its owner-photo tab.
  // isFresh checks whether that place was harvested within REHARVEST_DAYS.
  // markDone records the attempt time and bounds the place-history map to the
  // 500 most recently harvested places.
  // ---------- Owner-photo harvesting cache ----------
  const isFresh = (key) => {
    const t = readJSON(HARVESTED_KEY, {})[key];
    return !!t && Date.now() - t < REHARVEST_DAYS * 864e5;
  };
  function markDone(key) {
    const done = readJSON(HARVESTED_KEY, {});
    done[key] = Date.now();
    const entries = Object.entries(done).sort((a, b) => b[1] - a[1]).slice(0, 500);
    writeJSON(HARVESTED_KEY, Object.fromEntries(entries));
  }

  // ---------- Category and panel helpers ----------
  // These helpers inspect Maps' current category carousel and main panel.
  // carouselTabs selects tab elements that contain an image (the observed
  // gallery-category tab structure); tabLabel reads their accessible label.
  // panelEl finds the main region containing either a photo tile or a category
  // tab, which is the element temporarily concealed by the guard.
  // ---------- Category and panel helpers ----------
  const carouselTabs = () => [...document.querySelectorAll('[role="tab"]')].filter((t) => t.querySelector('img'));
  const tabLabel = (t) => t.getAttribute('aria-label') || '';
  const isSelected = (t) => !!t && t.getAttribute('aria-selected') === 'true';
  const findOwnerTab = () => carouselTabs().find((t) => OWNER_TAB_RE.test(tabLabel(t)));
  const selectedTab = () => carouselTabs().find(isSelected);

  function panelEl() {
    const n = document.querySelector(TILE_SEL) || carouselTabs()[0];
    return n ? n.closest('[role="main"]') : null;
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // Poll a condition until it becomes true or the timeout expires. This is
  // used for asynchronous category changes because Maps does not expose a
  // stable public event for completion of the gallery transition.
  async function waitFor(fn, timeout = 2500, step = 20) {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      if (fn()) return true;
      await sleep(step);
    }
    return false;
  }

  // Return a predicate that becomes true once the element's top/left position
  // has stopped changing for multiple checks. Harvesting uses this to wait for
  // the original category's layout to settle after switching back.
  function makeSettled(el) {
    let last = null;
    let count = 0;
    return () => {
      const r = el.getBoundingClientRect();
      const cur = r.left + ',' + r.top;
      if (cur === last) count++; else { count = 0; last = cur; }
      return count >= 2;
    };
  }

  // Rebuild a simple two-column masonry-like layout from the still-visible
  // tiles. Google assigns tile dimensions; this function preserves those sizes
  // and changes only left/top positions plus the container height. It is called
  // only when at least one tile was actually hidden and REPACK is enabled.
  function repack(tiles) {
    const shown = tiles
      .filter((t) => !t.dataset.promoHidden)
      .sort((a, b) => +a.dataset.photoIndex - +b.dataset.photoIndex);
    if (!shown.length) return;
    const w = parseFloat(shown[0].style.width) || 195;
    const cols = [4, 4 + w + GAP];
    const heights = [0, 0];
    for (const t of shown) {
      const c = heights[0] <= heights[1] ? 0 : 1;
      t.style.left = cols[c] + 'px';
      t.style.top = heights[c] + 'px';
      heights[c] += (parseFloat(t.style.height) || 139) + GAP;
    }
    const container = tiles[0].parentElement;
    if (container) container.style.height = Math.max(...heights) + 'px';
  }

  // ---------- Guard ----------
  // When hiding is enabled, a gallery may briefly display tiles before all
  // source metadata has arrived. The guard conceals the main panel during this
  // initial classification/owner-harvest pass. A timeout is installed as a
  // safety net; normal completion calls revealNow(), which removes the marker.
  // ---------- Guard ----------
  let guardOn = false;
  let guardTimer = null;
  let revealed = false;
  let revealedKey = '';

  function applyGuardAttr() {
    const p = panelEl();
    if (p && !p.hasAttribute(GUARD_ATTR)) p.setAttribute(GUARD_ATTR, '');
  }
  function startGuard() {
    guardOn = true;
    applyGuardAttr();
    clearTimeout(guardTimer);
    guardTimer = setTimeout(() => { revealNow(placeKey()); }, GUARD_MAX_MS);
  }
  function endGuard() {
    guardOn = false;
    clearTimeout(guardTimer);
    document.querySelectorAll(`[${GUARD_ATTR}]`).forEach((e) => e.removeAttribute(GUARD_ATTR));
  }
  function revealNow(key) {
    revealed = true;
    revealedKey = key;
    endGuard();
  }

  // ---------- Filtering ----------
  // recordOwnerTiles adds the image IDs currently displayed in the owner tab to
  // the persistent owner set. This is a fallback independent of hspqX labels.
  //
  // reasonForPhoto is the central classifier. It returns 'owner' for a business
  // upload, 'third-party' for an external photo, or an empty string for a tile
  // that should remain untouched. BUSINESS rules are checked first; external
  // rules are then checked separately. Note that gps-cs-s is not a match by
  // itself because customer photos may use that same URL kind.
  // ---------- Filtering ----------
  let observer = null;
  let harvesting = false;
  let baseSig = '';
  const attempted = new Set();

  function recordOwnerTiles(tiles) {
    let learned = false;
    for (const t of tiles) {
      const info = photoInfo(t);
      if (info && !ownerIds.has(info.id)) { ownerIds.add(info.id); learned = true; }
    }
    if (learned) saveOwnerIds();
  }

  function reasonForPhoto(info) {
    const meta = photoSources.get(info.id);
    const source = meta?.source || '';

    if (BUSINESS_PHOTO_ACTION && (
      ownerIds.has(info.id) ||
      (HIDE_BIZBUILDER && (source === 'bizbuilder' || source.startsWith('bizbuilder:')))
    )) return 'owner';

    if (EXTERNAL_PHOTO_ACTION && (
      info.kind === 'gps-proxy' ||
      (HIDE_TRUSTED_FOOD && source.startsWith('casanova:TRUSTED_FOOD'))
    )) return 'third-party';

    return '';
  }

  // process() is the main filtering pass. It reads the currently rendered tiles,
  // detects which category is selected, learns IDs when the owner tab is being
  // viewed, classifies each tile, and applies that category's configured action.
  //
  // Faded tiles retain their layout and receive the configured opacity. Hidden
  // tiles receive display:none and a data marker used by repack(). If a tile no
  // longer matches (for example, after switching categories), the script clears
  // only the styles/markers it previously applied. The observer is disconnected
  // during DOM/style writes to prevent its own changes from causing a loop.
  function process() {
    const tiles = getTiles();
    if (tiles.length) {
      if (observer) observer.disconnect();
      try {
        const sig = signature(tiles);
        const sel = selectedTab();
        if (sel && !OWNER_TAB_RE.test(tabLabel(sel))) baseSig = sig;

        const viewingOwner = isSelected(findOwnerTab()) && sig !== baseSig;
        if (viewingOwner && BUSINESS_PHOTO_ACTION) recordOwnerTiles(tiles);

        let anyHidden = false;
        for (const t of tiles) {
          const info = photoInfo(t);
          if (!info) continue;

          let why = '';
          if (!viewingOwner) why = reasonForPhoto(info);

          if (why) {
            const meta = photoSources.get(info.id);
            const action = why === 'owner' ? BUSINESS_PHOTO_ACTION : EXTERNAL_PHOTO_ACTION;
            if (!t.dataset.promoLogged) {
              t.dataset.promoLogged = '1';
              console.log('[promo-photos]', why, action, info.kind, info.id,
                meta?.source ? `source=${meta.source}` : 'source=not-yet-known', t);
            }
            if (meta?.source) t.dataset.promoSource = meta.source;
            if (action === 'fade') {
              delete t.dataset.promoHidden;
              t.style.display = '';
              t.dataset.promoDebug = '1';
              t.style.opacity = FADE_OPACITY;
            } else if (action === 'hide') {
              delete t.dataset.promoDebug;
              t.dataset.promoHidden = why;
              t.style.opacity = '';
              t.style.display = 'none';
              anyHidden = true;
            }
          } else {
            if (t.dataset.promoHidden) {
              delete t.dataset.promoHidden;
              t.style.display = '';
            }
            if (t.dataset.promoDebug) {
              delete t.dataset.promoDebug;
              delete t.dataset.promoSource;
              t.style.opacity = '';
            }
          }
        }
        if (REPACK && anyHidden) repack(tiles);
      } finally {
        if (observer) observer.observe(document.documentElement, OBS_OPTS);
      }
    }
    afterPass();
  }

  // ---------- Decide when to reveal / whether to harvest ----------
  // afterPass coordinates the panel guard and owner harvesting. If the current
  // place has no recent owner harvest and the owner tab exists, it asks harvest()
  // to collect IDs. If no harvest is needed (or the tab is unavailable), it
  // reveals the panel once usable gallery content exists.
  // ---------- Decide when to reveal / whether to harvest ----------
  function afterPass() {
    if (harvesting) return;
    const key = placeKey();
    const needsHarvest = AUTO_HARVEST_OWNER && !!BUSINESS_PHOTO_ACTION && key && !attempted.has(key) && !isFresh(key);
    if (!guardOn && !needsHarvest) return;

    if (!needsHarvest) {
      if (getTiles().length || carouselTabs().length) revealNow(key);
      return;
    }

    const tabs = carouselTabs();
    if (!tabs.length) return;
    const ownerBtn = tabs.find((t) => OWNER_TAB_RE.test(tabLabel(t)));
    if (!ownerBtn) { markDone(key); revealNow(key); return; }
    if (isSelected(ownerBtn)) {
      if (getTiles().length) { markDone(key); revealNow(key); }
      return;
    }
    const cur = tabs.find(isSelected);
    if (!cur || !getTiles().length) return;
    harvest(key, ownerBtn, cur);
  }

  // Temporarily select the owner tab, wait for its tiles to replace the current
  // gallery, collect their image IDs, then restore the original tab. The finally
  // block is important: it always clears the harvesting state, reruns filtering,
  // and releases the guard even if a UI transition times out or fails.
  async function harvest(key, ownerBtn, origBtn) {
    harvesting = true;
    attempted.add(key);
    const origSig = signature(getTiles());
    let ok = false;
    try {
      ownerBtn.click();
      const switched = await waitFor(
        () => isSelected(ownerBtn) && getTiles().length && signature(getTiles()) !== origSig
      );
      if (switched) {
        await sleep(80);
        recordOwnerTiles(getTiles());
        ok = true;
      }
      origBtn.click();
      await waitFor(() => isSelected(origBtn) && signature(getTiles()) === origSig);
      await waitFor(makeSettled(origBtn), 700, 30);
    } finally {
      baseSig = origSig;
      if (ok) markDone(key);
      harvesting = false;
      process();
      revealNow(key);
    }
  }

  // ---------- Observe ----------
  // MutationObserver keeps filtering in sync with Maps' dynamically rendered
  // gallery. childList/subtree catch inserted/replaced tiles; selected/style
  // attribute changes catch category switches and tile updates. Attribute
  // filtering is intentionally limited to the fields this script needs.
  // ---------- Observe ----------
  const OBS_OPTS = {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['style', 've-visible', 'aria-selected'],
  };

  // Add the CSS rule used by the guard, start observing the document, and run
  // an initial pass. document-start can occur before documentElement exists, so
  // wait for DOMContentLoaded in that case.
  function bootDomObserver() {
    if (!document.documentElement) {
      document.addEventListener('DOMContentLoaded', bootDomObserver, { once: true });
      return;
    }

    const style = document.createElement('style');
    style.textContent = `[${GUARD_ATTR}]{visibility:hidden !important}`;
    document.documentElement.appendChild(style);

    observer = new MutationObserver(onMutation);
    observer.observe(document.documentElement, OBS_OPTS);
    onMutation();
  }

  // Re-evaluate the current place/panel whenever Maps changes the DOM. A newly
  // opened place resets the reveal state; if hiding is configured, its panel is
  // guarded until the initial filtering/harvest pass completes.
  function onMutation() {
    const key = placeKey();

    const up = !!panelEl();
    if (!up) {
      revealed = false;
      if (guardOn && !harvesting) endGuard();
      return;
    }
    if (revealed && key !== revealedKey) revealed = false;
    if (GUARD_ENABLED && !revealed && !guardOn) startGuard();
    else if (guardOn) applyGuardAttr();
    process();
  }

  bootDomObserver();
})();
