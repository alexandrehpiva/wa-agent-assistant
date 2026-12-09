/**
 * FIXED scripts the daemon injects into the page. The model never writes JavaScript: it only picks an action (open,
 * click a reference, type, scroll...) and the daemon runs the code below, which only reads the page or positions the
 * focus. Arguments enter through `JSON.stringify` (the reference is validated first by `REF_PATTERN`).
 */
export const REF_PATTERN = /^e[0-9]{1,3}$/;

/** Cap on elements and text the snapshot returns. */
export const SNAPSHOT_LIMITS = { elements: 160, textChars: 6000, images: 20, minImageSide: 200 } as const;

/** Reads the page: title, visible text, interactive elements (they get `data-wa-ref`) and large images. */
export const SNAPSHOT_SCRIPT = `(() => {
  const MAX_EL = ${SNAPSHOT_LIMITS.elements}, MAX_TEXT = ${SNAPSHOT_LIMITS.textChars};
  const MAX_IMG = ${SNAPSHOT_LIMITS.images}, MIN_SIDE = ${SNAPSHOT_LIMITS.minImageSide};
  document.querySelectorAll('[data-wa-ref]').forEach((e) => e.removeAttribute('data-wa-ref'));
  const visible = (el) => {
    const r = el.getBoundingClientRect(); const s = getComputedStyle(el);
    return r.width > 1 && r.height > 1 && s.visibility !== 'hidden' && s.display !== 'none' && s.opacity !== '0';
  };
  const label = (el) => (el.getAttribute('aria-label') || el.innerText || el.placeholder || el.title || el.alt || el.name || '')
    .replace(/\\s+/g, ' ').trim().slice(0, 90);
  const elements = []; let n = 0;
  const selector = 'a[href],button,input:not([type=hidden]),select,textarea,[role=button],[role=link],[role=tab],[role=checkbox],[role=option],summary';
  // Open popup (postal code, location, cookies, login): the last visible container, in fixed or absolute position, that
  // looks like a dialog and has controls inside. Its controls come FIRST; otherwise they end up at the page end and the cap cuts them.
  let dlg = null;
  for (const c of document.querySelectorAll('[role=dialog],[aria-modal=true],[class*=modal i],[class*=popover i],[class*=dialog i],[class*=drawer i],[class*=overlay i]')) {
    if (!visible(c)) continue;
    const r = c.getBoundingClientRect();
    if (r.width < 150 || r.height < 60 || r.width * r.height > 0.9 * window.innerWidth * window.innerHeight) continue;
    const pos = getComputedStyle(c).position;
    if (pos !== 'fixed' && pos !== 'absolute' && !c.matches('[role=dialog],[aria-modal=true]')) continue;
    if (!c.querySelector(selector)) continue;
    dlg = c;
  }
  const inDlg = (el) => !!dlg && dlg.contains(el);
  const all = Array.from(document.querySelectorAll(selector));
  const ordered = dlg ? all.filter(inDlg).concat(all.filter((e) => !inDlg(e))) : all;
  for (const el of ordered) {
    if (n >= MAX_EL) break;
    if (!visible(el)) continue;
    n += 1; el.setAttribute('data-wa-ref', 'e' + n);
    const tag = el.tagName.toLowerCase(); const type = el.getAttribute('type') || '';
    const field = tag === 'input' || tag === 'textarea';
    elements.push({
      ref: 'e' + n, tag, type, text: label(el), popup: inDlg(el),
      href: tag === 'a' ? el.href : undefined,
      value: field && type !== 'password' ? String(el.value || '').slice(0, 60) : undefined,
    });
  }
  const popupText = dlg ? (dlg.innerText || '').replace(/[ \\t]+/g, ' ').replace(/\\n{3,}/g, '\\n\\n').trim().slice(0, 1200) : '';
  const images = []; const seen = new Set();
  const add = (raw) => { try { const u = new URL(raw, location.href).href; if (!seen.has(u) && !u.startsWith('data:')) { seen.add(u); images.push(u); } } catch (e) {} };
  const og = document.querySelector('meta[property="og:image"],meta[name="twitter:image"]');
  if (og && og.content) add(og.content);
  const rel = document.querySelector('link[rel="image_src"]');
  if (rel && rel.href) add(rel.href);
  const best = (im) => {
    const set = im.getAttribute('srcset') || im.getAttribute('data-srcset') || '';
    const biggest = set.split(',').map((p) => p.trim().split(/\\s+/)).filter((p) => p[0]).sort((a, b) => parseFloat(b[1] || '0') - parseFloat(a[1] || '0'))[0];
    return im.currentSrc || im.getAttribute('data-old-hires') || im.getAttribute('data-src') || im.getAttribute('data-lazy-src') || (biggest && biggest[0]) || im.src;
  };
  for (const im of document.images) {
    if (images.length >= MAX_IMG) break;
    const r = im.getBoundingClientRect();
    const w = Math.max(im.naturalWidth, r.width), h = Math.max(im.naturalHeight, r.height);
    if (w < MIN_SIDE || h < MIN_SIDE) continue;
    const src = best(im);
    if (src) add(src);
  }
  const text = (document.body ? document.body.innerText : '').replace(/[ \\t]+/g, ' ').replace(/\\n{3,}/g, '\\n\\n').trim().slice(0, MAX_TEXT);
  const canon = document.querySelector('link[rel="canonical"]');
  const ogUrl = document.querySelector('meta[property="og:url"]');
  return { url: location.href, title: document.title.slice(0, 200), canonical: (canon && canon.href) || (ogUrl && ogUrl.content) || '', text, popupText, elements, images };
})()`;

/** Puts the focus on a field and returns what it is (to refuse password and card fields). */
export const focusScript = (ref: string): string => `(() => {
  const el = document.querySelector('[data-wa-ref=' + JSON.stringify(${JSON.stringify(ref)}) + ']');
  if (!el) return { error: 'ref' };
  el.scrollIntoView({ block: 'center' }); el.focus(); if (el.select) el.select();
  return { ok: true, type: (el.getAttribute('type') || '').toLowerCase(), autocomplete: (el.getAttribute('autocomplete') || '').toLowerCase(), tag: el.tagName.toLowerCase() };
})()`;

/** Center of the element (after scrolling to it) for the click, and what it is. */
export const centerScript = (ref: string): string => `(() => {
  const el = document.querySelector('[data-wa-ref=' + JSON.stringify(${JSON.stringify(ref)}) + ']');
  if (!el) return { error: 'ref' };
  el.scrollIntoView({ block: 'center', inline: 'center' });
  const r = el.getBoundingClientRect();
  const x = Math.round(r.left + r.width / 2), y = Math.round(r.top + r.height / 2);
  const hit = document.elementFromPoint(x, y);
  const covered = !(hit && (hit === el || el.contains(hit) || hit.contains(el)));
  const disabled = el.disabled === true || el.getAttribute('aria-disabled') === 'true';
  return { x, y, covered, disabled, tag: el.tagName.toLowerCase(), type: (el.getAttribute('type') || '').toLowerCase(), download: el.hasAttribute('download') };
})()`;

/** Click through the element itself (when another element covers the point: cookie banner, modal overlay). */
export const clickScript = (ref: string): string => `(() => {
  const el = document.querySelector('[data-wa-ref=' + JSON.stringify(${JSON.stringify(ref)}) + ']');
  if (!el) return { error: 'ref' };
  el.click();
  return { ok: true };
})()`;

/** Does the CSS selector (written by the model, only READ by `querySelector`) exist and is it visible? */
export const selectorVisibleScript = (selector: string): string => `(() => {
  try {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return false;
    const r = el.getBoundingClientRect(); const s = getComputedStyle(el);
    return r.width > 1 && r.height > 1 && s.visibility !== 'hidden' && s.display !== 'none';
  } catch (e) { return false; }
})()`;

export const scrollScript = (pixels: number): string =>
  `window.scrollBy(0, ${Math.trunc(pixels)}); ({ y: Math.round(window.scrollY), height: document.documentElement.scrollHeight })`;

export const PAGE_TEXT_SCRIPT = "(document.body ? document.body.innerText : '').slice(0, 20000)";
export const PAGE_STATE_SCRIPT = `(() => {
  const canon = document.querySelector('link[rel="canonical"]');
  const ogUrl = document.querySelector('meta[property="og:url"]');
  return { url: location.href, title: document.title.slice(0, 200), canonical: (canon && canon.href) || (ogUrl && ogUrl.content) || '' };
})()`;

/** Resolves when the page stopped changing (no mutations for `quietMs`), at most after `maxMs`: waits for animation and popup content. */
export const domQuietScript = (quietMs: number, maxMs: number): string => `new Promise((resolve) => {
  let timer = null; let finished = false;
  const finish = () => { if (finished) return; finished = true; observer.disconnect(); resolve(true); };
  const arm = () => { clearTimeout(timer); timer = setTimeout(finish, ${Math.trunc(quietMs)}); };
  const observer = new MutationObserver(arm);
  observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
  arm();
  setTimeout(finish, ${Math.trunc(maxMs)});
})`;
