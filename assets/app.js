/* ==========================================================================
   STREET.SHOP (ST.SHOP) — логика витрины
   Каталог, фильтры, подбор по росту и весу, галерея и заказ в Telegram.
   ========================================================================== */
(function () {
  'use strict';

  const DATA = window.ST_SHOP_DATA;
  const grid = document.getElementById('productGrid');
  const resultCount = document.getElementById('resultCount');

  if (!DATA || !Array.isArray(DATA.products) || !grid) {
    if (resultCount) resultCount.textContent = 'Не удалось загрузить каталог. Обновите страницу.';
    return;
  }

  const PRODUCTS = DATA.products;
  const CATS = DATA.cats;
  const META = DATA.meta;
  const TG_URL = META.telegramUrl || 'https://t.me/STREETshop35';
  const STORAGE_KEY = 'stshop_state_v1';
  const MODES = ['drop', 'opt'];
  const SORTS = ['default', 'price-asc', 'price-desc', 'discount', 'photos', 'name'];
  const DEFAULT_FIT = { height: 178, weight: 75 };
  const FIT_RANGE = { height: { min: 130, max: 220 }, weight: { min: 35, max: 200 } };
  const SLIDER_RANGE = { height: { min: 145, max: 205 }, weight: { min: 45, max: 130 } };
  const SIZE_BITS = { XS: 0, S: 1, M: 2, L: 3, XL: 4, XXL: 5, XXXL: 6 };
  const CLOTHES_ORDER = ['XS', 'S', 'M', 'L', 'XL', 'XXL', 'XXXL'];
  const reduceMotion = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.prototype.slice.call(root.querySelectorAll(sel));

  const byId = new Map(PRODUCTS.map((p) => [p.id, p]));
  const byArt = new Map(PRODUCTS.map((p) => [p.art, p]));
  const CAT_LABEL = {};
  CATS.forEach((c) => { CAT_LABEL[c.id] = c.label; });
  const catLabel = (id) => CAT_LABEL[id] || id;
  const SHOES_TOTAL = PRODUCTS.filter((p) => p.cat === 'shoes').length;

  /* ---------- Форматирование и утилиты ---------- */
  const ESC_MAP = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ESC_MAP[c]);
  const NBSP = '\u00A0';
  const RUB = '\u20BD';
  const DASH_MINUS = '\u2212';
  const groupDigits = (n, sep) => String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, sep);
  const fmtPrice = (n) => groupDigits(n, NBSP) + NBSP + RUB;
  const fmtPriceText = (n) => groupDigits(n, ' ') + ' ' + RUB;

  function plural(n, forms) {
    const n10 = n % 10;
    const n100 = n % 100;
    if (n10 === 1 && n100 !== 11) return forms[0];
    if (n10 >= 2 && n10 <= 4 && (n100 < 12 || n100 > 14)) return forms[1];
    return forms[2];
  }

  // Нормализация поиска: регистр, ё → е, «×» → x, тире → дефис.
  const normalize = (s) => String(s).toLowerCase()
    .replace(/\u0451/g, '\u0435')
    .replace(/\u00d7/g, 'x')
    .replace(/[\u2013\u2014\u2212]/g, '-')
    .replace(/\s+/g, ' ')
    .trim();

  const pad2 = (n) => (n < 10 ? '0' + n : String(n));
  const clamp = (n, min, max) => Math.max(min, Math.min(max, n));
  const parseStrictInt = (val) => {
    const s = String(val).trim();
    return /^\d+$/.test(s) ? parseInt(s, 10) : NaN;
  };

  function sizeToken(label) {
    const m = /^([A-Za-z]+)/.exec(String(label).trim());
    return m ? m[1].toUpperCase() : '';
  }

  function compareClothesSize(a, b) {
    const ia = CLOTHES_ORDER.indexOf(sizeToken(a));
    const ib = CLOTHES_ORDER.indexOf(sizeToken(b));
    if (ia !== ib) return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
    const na = +((/\((\d+)\)/.exec(a) || [])[1] || 0);
    const nb = +((/\((\d+)\)/.exec(b) || [])[1] || 0);
    if (na !== nb) return na - nb;
    return a.localeCompare(b, 'ru');
  }

  /* ---------- Состояние и localStorage ---------- */
  function defaultState() {
    return { mode: 'drop', fit: { height: DEFAULT_FIT.height, weight: DEFAULT_FIT.weight }, fitTouched: false, fitActive: false, sizes: {}, favs: [], sort: 'default' };
  }

  function isValidHeight(h) { return Number.isInteger(h) && h >= FIT_RANGE.height.min && h <= FIT_RANGE.height.max; }
  function isValidWeight(w) { return Number.isInteger(w) && w >= FIT_RANGE.weight.min && w <= FIT_RANGE.weight.max; }
  function isValidFit(h, w) { const hh = +h; const ww = +w; return Number.isInteger(hh) && Number.isInteger(ww) && isValidHeight(hh) && isValidWeight(ww); }

  function loadState() {
    const base = defaultState();
    try {
      const raw = window.localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const saved = JSON.parse(raw);
        if (saved && typeof saved === 'object') {
          if (saved.fit && isValidFit(saved.fit.height, saved.fit.weight)) {
            base.fit = { height: Math.round(+saved.fit.height), weight: Math.round(+saved.fit.weight) };
          }
          base.fitTouched = saved.fitTouched === true;
          base.fitActive = saved.fitActive === true;
          if (base.fitActive) base.fitTouched = true;
          if (saved.sizes && typeof saved.sizes === 'object') {
            Object.keys(saved.sizes).forEach((key) => {
              const p = byId.get(+key);
              if (!p || !Array.isArray(p.sizes) || !p.sizes.length) return;
              const val = saved.sizes[key] == null ? '' : String(saved.sizes[key]);
              if (val && p.sizes.indexOf(val) !== -1) base.sizes[p.id] = val;
            });
          }
          if (Array.isArray(saved.favs)) {
            const seen = new Set();
            saved.favs.forEach((id) => {
              const num = +id;
              if (byId.has(num) && !seen.has(num)) {
                seen.add(num);
                base.favs.push(num);
              }
            });
          }
          if (typeof saved.sort === 'string' && SORTS.indexOf(saved.sort) !== -1) base.sort = saved.sort;
          if (typeof saved.mode === 'string' && MODES.indexOf(saved.mode) !== -1) base.mode = saved.mode;
        }
      }
    } catch (err) { /* localStorage недоступен — работаем без сохранения */ }
    try {
      const m = new URLSearchParams(window.location.search).get('mode');
      if (m && MODES.indexOf(m) !== -1) base.mode = m;
    } catch (err) {}
    return base;
  }

  function saveState() {
    try { window.localStorage.setItem(STORAGE_KEY, JSON.stringify(state)); } catch (err) {}
  }

  const state = loadState();
  const isFav = (id) => state.favs.indexOf(id) !== -1;
  const isOpt = () => state.mode === 'opt';
  const hasOptPrice = (p) => typeof p.optPrice === 'number' && Number.isFinite(p.optPrice) && p.optPrice > 0;
  const unitPrice = (p) => (isOpt() && hasOptPrice(p) ? p.optPrice : p.price);

  // UI-состояние, которое не сохраняется между визитами.
  const ui = {
    category: 'all',
    query: '',
    brand: 'all',
    size: 'all',
    activeProducts: [],
    currentId: null,
    galleryIndex: 0,
    modalLastFocus: null,
    openTimer: null,
    closeTimer: null,
    toastTimer: null,
    copyTimer: null,
    galleryPointer: null,
    pills: []
  };

  const HAY = new Map(PRODUCTS.map((p) => [p.id, normalize([p.name, p.art, p.brand, catLabel(p.cat)].join(' '))]));

  /* ---------- Подбор по росту и весу ----------
     Скрытая маска посадки: бит 0..6 = XS, S, M, L, XL, XXL, XXXL.
     Рост задаёт базовый индекс, ИМТ сдвигает его, затем берём два соседних размера. */
  function fitIndex(height, weight) {
    let idx = height < 162 ? 0 : height < 170 ? 1 : height < 178 ? 2 : height < 186 ? 3 : height < 193 ? 4 : height < 200 ? 5 : 6;
    const bmi = weight / Math.pow(height / 100, 2);
    const shift = bmi < 18.5 ? -1 : bmi < 25 ? 0 : bmi < 30 ? 1 : bmi < 35 ? 2 : 3;
    return clamp(idx + shift, 0, 5);
  }

  function fitMask(height, weight) {
    const idx = fitIndex(height, weight);
    return (1 << idx) | (1 << (idx + 1));
  }

  function productFits(p, fit) {
    if (p.cat === 'shoes' || typeof p.fit !== 'number') return true;
    return p.stock === true && (p.fit & fitMask(fit.height, fit.weight)) !== 0;
  }

  function countClothes(fit) {
    const mask = fitMask(fit.height, fit.weight);
    let count = 0;
    for (let i = 0; i < PRODUCTS.length; i++) {
      const p = PRODUCTS[i];
      if (p.cat !== 'shoes' && p.stock && (p.fit & mask)) count++;
    }
    return count;
  }

  function sizeIsRecommended(p, label, mask) {
    if (!p || p.cat === 'shoes') return false;
    const bit = SIZE_BITS[sizeToken(label)];
    if (bit == null) return false;
    const m = mask == null ? fitMask(state.fit.height, state.fit.weight) : mask;
    return (m & (1 << bit)) !== 0;
  }

  function recommendedSizes(p, mask) {
    if (!p || p.cat === 'shoes') return [];
    const m = mask == null ? fitMask(state.fit.height, state.fit.weight) : mask;
    return (p.sizes || []).filter((s) => sizeIsRecommended(p, s, m));
  }

  function selectedSize(p) {
    if (!p) return null;
    const s = state.sizes[p.id];
    return typeof s === 'string' && Array.isArray(p.sizes) && p.sizes.indexOf(s) !== -1 ? s : null;
  }

  /* ---------- Сообщение в Telegram ---------- */
  function buildMessage(p) {
    const lines = [];
    const size = selectedSize(p);
    const optMode = isOpt() && hasOptPrice(p);
    if (optMode) {
      lines.push('Здравствуйте! Интересует оптовый заказ (от 7 шт. / по договорённости):');
    } else {
      lines.push(p.stock ? 'Здравствуйте! Хочу заказать:' : 'Здравствуйте! Хочу уточнить наличие:');
    }
    lines.push('• Товар: ' + p.name);
    lines.push('• Артикул: ' + p.art);
    lines.push(optMode ? '• Оптовая цена: ' + fmtPriceText(p.optPrice) + '/шт.' : '• Цена: ' + fmtPriceText(p.price));
    if (p.cat === 'shoes') {
      lines.push('• Размер (EU): ' + (size != null ? size : 'уточнить'));
    } else {
      lines.push('• Размер: ' + (size != null ? size : 'уточнить'));
      if (!optMode && state.fitTouched) {
        lines.push('• Рост: ' + state.fit.height + ' см, вес: ' + state.fit.weight + ' кг');
      }
    }
    if (!p.stock) lines.push('• Наличие: подскажите, пожалуйста, есть ли в наличии');
    if (p.n === 0) lines.push('• Фото: пришлите, пожалуйста, реальные фото');
    return lines.join('\n');
  }

  function orderLink(p) {
    return TG_URL + '?text=' + encodeURIComponent(buildMessage(p));
  }

  /* ---------- Карточки каталога ---------- */
  function discountPct(p) {
    return p.stock && p.old && p.old > p.price ? Math.round((1 - p.price / p.old) * 100) : 0;
  }

  function discountAbs(p) {
    return p.stock && p.old && p.old > p.price ? p.old - p.price : 0;
  }

  function fitStripHTML(p) {
    if (!p.stock) {
      return '<span class="fit-strip fit-strip--out"><svg class="ico" aria-hidden="true"><use href="#i-info"></use></svg><span>Нет в наличии — уточните в Telegram</span></span>';
    }
    const h = state.fit.height;
    const w = state.fit.weight;
    const fits = productFits(p, state.fit);
    if (state.fitActive && fits) {
      return '<span class="fit-strip fit-strip--ok"><svg class="ico" aria-hidden="true"><use href="#i-check"></use></svg><span>Подходит под ваши параметры</span></span>';
    }
    if (state.fitTouched) {
      return fits
        ? '<span class="fit-strip fit-strip--ok"><svg class="ico" aria-hidden="true"><use href="#i-check"></use></svg><span>Подходит: ' + h + ' см, ' + w + ' кг</span></span>'
        : '<span class="fit-strip fit-strip--no"><svg class="ico" aria-hidden="true"><use href="#i-sliders"></use></svg><span>Не подходит: ' + h + ' см, ' + w + ' кг</span></span>';
    }
    return '<span class="fit-strip"><svg class="ico" aria-hidden="true"><use href="#i-sliders"></use></svg><span>Подбор по росту и весу</span></span>';
  }

  function sizeButtonHTML(p, s, rec) {
    const on = selectedSize(p) === s;
    const shoes = p.cat === 'shoes';
    return '<button class="size-chip' + (on ? ' is-active' : '') + (rec ? ' is-rec' : '')
      + '" type="button" data-size="' + esc(s) + '" aria-pressed="' + (on ? 'true' : 'false') + '"'
      + ' aria-label="' + (shoes ? 'Размер EU ' : 'Размер ') + esc(s) + '">' + esc(s) + '</button>';
  }

  function sizeRowHTML(p) {
    const shoes = p.cat === 'shoes';
    const label = shoes ? 'EU:' : 'Размеры:';
    const aria = (shoes ? 'Доступные размеры EU' : 'Доступные размеры в наличии') + ': ' + esc(p.name);
    if (!p.sizes || !p.sizes.length) {
      return '<div class="size-row size-row--empty" role="group" aria-label="' + aria + '"><span class="size-row__label">' + label + '</span><span class="size-empty">уточнить</span></div>';
    }
    const rec = state.fitTouched && !shoes;
    const mask = rec ? fitMask(state.fit.height, state.fit.weight) : 0;
    const chips = p.sizes.map((s) => sizeButtonHTML(p, s, rec && sizeIsRecommended(p, s, mask))).join('');
    return '<div class="size-row" role="group" aria-label="' + aria + '"><span class="size-row__label">' + label + '</span>' + chips + '</div>';
  }

  function cardHTML(p) {
    const shoes = p.cat === 'shoes';
    const optMode = isOpt() && hasOptPrice(p);
    const ctaText = !p.stock ? 'Уточнить наличие' : (optMode ? 'Заказать опт в Telegram' : 'Заказать в Telegram');
    const ctaClass = p.stock ? 'btn--lime' : 'btn--out';
    const cat = catLabel(p.cat);
    const shownPrice = optMode ? p.optPrice : p.price;
    const hasOld = !optMode && !!(p.stock && p.old && p.old > p.price);
    const old = hasOld ? p.old : 0;
    const disc = hasOld ? discountPct(p) : 0;
    const hasPhotos = p.n > 0;
    const catBadge = '<span class="card__badge card__badge--cat">' + esc(cat) + '</span>';
    const outBadge = p.stock ? '' : '<span class="card__badge card__badge--out">Нет в наличии</span>';
    let mediaInner;
    if (hasPhotos) {
      mediaInner = '<img class="card__img" src="' + p.dir + '/01.webp" width="480" height="600" loading="lazy" decoding="async" alt="">';
    } else {
      mediaInner = '<span class="card__placeholder">'
        + '<span class="card__placeholder-icon"><svg class="ico" aria-hidden="true"><use href="#i-image"></use></svg></span>'
        + '<strong>Скоро закончим фотосет</strong>'
        + '<span class="card__placeholder-text">Живые фото появятся совсем скоро — заказать можно уже сейчас</span>'
        + '</span>';
    }
    const photosBadge = hasPhotos
      ? '<span class="card__photos"><svg class="ico" aria-hidden="true"><use href="#i-image"></use></svg>' + p.n + ' фото</span>'
        + '<span class="card__zoom" aria-hidden="true"><svg class="ico"><use href="#i-arrow-up-right"></use></svg></span>'
      : '';
    const oldHTML = old ? '<s class="price-old">' + fmtPrice(old) + '</s>' : '';
    const tagHTML = optMode
      ? '<span class="opt-tag">ОПТ</span><span class="price-ref">дроп ' + fmtPrice(p.price) + '</span>'
      : (old && disc > 0 ? '<span class="sale-tag">' + DASH_MINUS + disc + '%</span>' : '');
    const fitRow = shoes ? '' : '<div class="card__fitrow">' + fitStripHTML(p) + '</div>';
    const openLabel = 'Открыть карточку: ' + esc(p.name) + ', ' + p.art + (hasPhotos ? ', ' + p.n + ' фото' : ', скоро закончим фотосет');
    const favOn = isFav(p.id);
    const favBtn = '<button class="card__fav' + (favOn ? ' is-fav' : '') + '" type="button" data-fav="' + p.id + '" aria-pressed="' + (favOn ? 'true' : 'false') + '" aria-label="' + (favOn ? 'Убрать из избранного: ' : 'Добавить в избранное: ') + esc(p.name) + '"><svg class="ico" aria-hidden="true"><use href="#i-heart"></use></svg></button>';

    return '<article class="card' + (p.stock ? '' : ' card--out') + '" data-id="' + p.id + '" data-cat="' + p.cat + '">'
      + '<div class="card__media">'
      + '<button class="card__open" type="button" data-open="' + p.id + '" aria-label="' + openLabel + '">'
      + mediaInner + '<span class="card__badges">' + catBadge + outBadge + '</span>' + photosBadge
      + '</button>'
      + favBtn
      + '</div>'
      + '<div class="card__body">'
      + '<div class="card__meta"><span class="card__brand">' + esc(p.brand) + '</span><span class="card__art">' + p.art + '</span></div>'
      + '<h3 class="card__name"><button class="card__name-btn" type="button" data-open="' + p.id + '" tabindex="-1">' + esc(p.name) + '</button></h3>'
      + '<div class="card__sizes">' + sizeRowHTML(p) + '</div>'
      + fitRow
      + '<div class="card__price"><strong class="price-now">' + fmtPrice(shownPrice) + '</strong>' + oldHTML + tagHTML + '</div>'
      + '<a class="btn ' + ctaClass + ' card__cta" href="' + orderLink(p) + '" target="_blank" rel="noopener" aria-label="' + ctaText + ': ' + esc(p.name) + ', ' + p.art + '"><svg class="ico" aria-hidden="true"><use href="#i-send"></use></svg><span>' + ctaText + '</span></a>'
      + '</div>'
      + '</article>';
  }

  /* ---------- Фильтрация, сортировка, счётчики ---------- */
  function queryTokens() {
    return normalize(ui.query).split(' ').filter(Boolean);
  }

  function passesBaseFilters(p, tokens, fitOn, mask) {
    if (!p.stock || !Array.isArray(p.sizes) || !p.sizes.length) return false;
    if (isOpt() && !hasOptPrice(p)) return false;
    if (ui.brand !== 'all' && p.brand !== ui.brand) return false;
    if (ui.size !== 'all' && (!Array.isArray(p.sizes) || p.sizes.indexOf(ui.size) === -1)) return false;
    if (tokens.length) {
      const h = HAY.get(p.id);
      for (let i = 0; i < tokens.length; i++) {
        if (h.indexOf(tokens[i]) === -1) return false;
      }
    }
    if (fitOn && p.cat !== 'shoes' && (!p.stock || (p.fit & mask) === 0)) return false;
    return true;
  }

  function getFiltered() {
    const tokens = queryTokens();
    const fitOn = state.fitActive;
    const mask = fitMask(state.fit.height, state.fit.weight);
    const list = PRODUCTS.filter((p) => {
      if (ui.category === 'fav') {
        if (!isFav(p.id)) return false;
      } else if (ui.category !== 'all' && p.cat !== ui.category) {
        return false;
      }
      return passesBaseFilters(p, tokens, fitOn, mask);
    });
    if (state.sort === 'price-asc') list.sort((a, b) => unitPrice(a) - unitPrice(b) || a.id - b.id);
    else if (state.sort === 'price-desc') list.sort((a, b) => unitPrice(b) - unitPrice(a) || a.id - b.id);
    else if (state.sort === 'discount') list.sort((a, b) => discountPct(b) - discountPct(a) || discountAbs(b) - discountAbs(a) || a.id - b.id);
    else if (state.sort === 'photos') list.sort((a, b) => b.n - a.n || a.id - b.id);
    else if (state.sort === 'name') list.sort((a, b) => a.name.localeCompare(b.name, 'ru'));
    else list.sort((a, b) => a.id - b.id);
    return list;
  }

  function computeCounts() {
    const tokens = queryTokens();
    const fitOn = state.fitActive;
    const mask = fitMask(state.fit.height, state.fit.weight);
    const counts = { all: 0, fav: 0 };
    CATS.forEach((c) => { counts[c.id] = 0; });
    for (let i = 0; i < PRODUCTS.length; i++) {
      const p = PRODUCTS[i];
      if (!passesBaseFilters(p, tokens, fitOn, mask)) continue;
      counts.all++;
      if (isFav(p.id)) counts.fav++;
      if (counts[p.cat] != null) counts[p.cat]++;
    }
    return counts;
  }

  function initPills() {
    const box = $('#catPills');
    if (!box) return;
    const pillsHTML = CATS.map((c) => '<button class="cat-pill" type="button" data-cat="' + c.id + '" aria-pressed="false"><span>' + esc(c.label) + '</span><span class="cat-pill__count">0</span></button>');
    pillsHTML.push('<button class="cat-pill cat-pill--fav" type="button" data-cat="fav" aria-pressed="false"><svg class="ico" aria-hidden="true"><use href="#i-heart"></use></svg><span>Избранное</span><span class="cat-pill__count">0</span></button>');
    box.innerHTML = pillsHTML.join('');
    ui.pills = $$('.cat-pill', box).map((el) => ({ el, id: el.dataset.cat, countEl: $('.cat-pill__count', el) }));
    box.addEventListener('click', (e) => {
      const btn = e.target.closest('.cat-pill');
      if (!btn) return;
      if (ui.category === btn.dataset.cat) return;
      ui.category = btn.dataset.cat;
      renderCatalog();
    });
  }

  function syncFavCounters() {
    const totalFavs = state.favs.length;
    const hBtn = $('#headerFavBtn');
    const hCnt = $('#headerFavCount');
    if (hBtn) {
      hBtn.classList.toggle('has-favs', totalFavs > 0);
      hBtn.classList.toggle('is-active', ui.category === 'fav');
      hBtn.setAttribute('aria-label', totalFavs > 0 ? 'Избранное: ' + totalFavs : 'Открыть избранное');
    }
    if (hCnt) {
      hCnt.textContent = totalFavs;
      hCnt.hidden = totalFavs === 0;
    }
    const mCnt = $('#mobileFavCount');
    if (mCnt) mCnt.textContent = totalFavs;
    const favPill = ui.pills.find((x) => x.id === 'fav');
    if (favPill) favPill.el.classList.toggle('has-favs', totalFavs > 0);
  }

  function triggerHeartPop(btn) {
    if (!btn || reduceMotion) return;
    btn.classList.remove('is-pop');
    void btn.offsetWidth;
    btn.classList.add('is-pop');
  }

  function toggleFav(id, triggerBtn) {
    const p = byId.get(id);
    if (!p) return;
    const idx = state.favs.indexOf(id);
    let added = false;
    if (idx === -1) {
      state.favs.push(id);
      added = true;
    } else {
      state.favs.splice(idx, 1);
    }
    saveState();

    // Update card button in place
    const cardBtn = grid.querySelector('.card__fav[data-fav="' + id + '"]');
    if (cardBtn) {
      cardBtn.classList.toggle('is-fav', added);
      cardBtn.setAttribute('aria-pressed', added ? 'true' : 'false');
      cardBtn.setAttribute('aria-label', (added ? 'Убрать из избранного: ' : 'Добавить в избранное: ') + p.name);
      if (added) triggerHeartPop(cardBtn);
    }
    // Update modal button if open for this item
    if (ui.currentId === id) syncModalFav(p, added);
    if (triggerBtn && triggerBtn !== cardBtn && added) triggerHeartPop(triggerBtn);

    if (ui.category === 'fav') renderCatalog();
    else { updatePills(); syncFavCounters(); }

    toast(added ? 'Добавлено в избранное' : 'Убрано из избранного');
  }

  function updatePills() {
    const counts = computeCounts();
    ui.pills.forEach(({ el, id, countEl }) => {
      countEl.textContent = counts[id] != null ? counts[id] : 0;
      const on = ui.category === id;
      el.classList.toggle('is-active', on);
      el.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    syncFavCounters();
  }

  function renderChips() {
    const box = $('#activeChips');
    if (!box) return;
    const chips = [];
    if (state.fitActive) chips.push({ key: 'fit', label: 'Рост ' + state.fit.height + ' см · вес ' + state.fit.weight + ' кг' });
    if (ui.size !== 'all') chips.push({ key: 'size', label: (/^\d+$/.test(ui.size) ? 'Размер EU ' : 'Размер ') + ui.size });
    if (ui.query.trim()) chips.push({ key: 'query', label: 'Поиск: «' + ui.query.trim() + '»' });
    if (ui.brand !== 'all') chips.push({ key: 'brand', label: 'Бренд: ' + ui.brand });
    if (!chips.length) { box.innerHTML = ''; return; }
    let html = chips.map((c) => '<span class="chip">' + esc(c.label)
      + '<button class="chip__x" type="button" data-chip="' + c.key + '" aria-label="Убрать фильтр: ' + esc(c.label) + '"><svg class="ico" aria-hidden="true"><use href="#i-close"></use></svg></button></span>').join('');
    html += '<button class="chip--reset" type="button" data-chip="all">Сбросить всё</button>';
    box.innerHTML = html;
  }

  function updateEmpty(list) {
    const empty = $('#emptyState');
    if (!empty) return;
    const isEmpty = list.length === 0;
    empty.hidden = !isEmpty;
    if (!isEmpty) return;
    const text = $('#emptyText');
    const resetFit = $('#emptyResetFit');
    const hasOther = !!(ui.query.trim() || ui.brand !== 'all' || (ui.category !== 'all' && ui.category !== 'fav') || ui.size !== 'all');
    if (ui.category === 'fav' && state.favs.length === 0) {
      text.textContent = 'В избранном пока пусто. Нажимайте на сердечко на карточках вещей, чтобы сохранить то, что понравилось.';
    } else if (state.fitActive && hasOther) {
      text.textContent = 'Среди вещей, подходящих под ваши параметры, ничего не нашлось. Снимите часть фильтров или измените рост и вес.';
    } else if (state.fitActive) {
      text.textContent = 'Для роста ' + state.fit.height + ' см и веса ' + state.fit.weight + ' кг в этой категории пока ничего не подошло. Измените параметры или снимите подбор.';
    } else if (ui.size !== 'all') {
      text.textContent = 'В размере ' + ui.size + ' сейчас ничего не нашлось среди выбранных фильтров. Сбросьте часть фильтров или выберите другой размер.';
    } else {
      text.textContent = 'Попробуйте изменить запрос или сбросить фильтры — в каталоге ' + PRODUCTS.length + ' ' + plural(PRODUCTS.length, ['модель', 'модели', 'моделей']) + '.';
    }
    if (resetFit) resetFit.hidden = !state.fitActive;
  }

  function updateCount(list) {
    if (!resultCount) return;
    const total = list.length;
    const clothes = list.filter((p) => p.cat !== 'shoes').length;
    const shoes = total - clothes;
    let html = 'Найдено <b>' + total + '</b> ' + plural(total, ['модель', 'модели', 'моделей']);
    if (state.fitActive) {
      html += ' <span class="dot"></span> ' + clothes + ' ' + plural(clothes, ['модель', 'модели', 'моделей']) + ' одежды + ' + shoes + ' ' + plural(shoes, ['пара', 'пары', 'пар']) + ' обуви';
    }
    resultCount.innerHTML = html;
  }

  function renderCards(list) {
    if (!list.length) {
      grid.innerHTML = '';
      grid.hidden = true;
      return;
    }
    grid.hidden = false;
    grid.innerHTML = list.map(cardHTML).join('');
  }

  function renderCatalog() {
    const list = getFiltered();
    ui.activeProducts = list;
    updatePills();
    renderCards(list);
    updateCount(list);
    renderChips();
    updateEmpty(list);
  }

  // Точечное обновление карточек при изменении роста/веса (без перерисовки сетки).
  function refreshCardsForFit() {
    $$('.card', grid).forEach((card) => {
      const p = byId.get(+card.dataset.id);
      if (!p) return;
      if (p.cat !== 'shoes') {
        const row = $('.card__fitrow', card);
        if (row) row.innerHTML = fitStripHTML(p);
      }
      const rec = state.fitTouched && p.cat !== 'shoes';
      const mask = rec ? fitMask(state.fit.height, state.fit.weight) : 0;
      $$('.size-chip', card).forEach((b) => {
        b.classList.toggle('is-rec', !!mask && sizeIsRecommended(p, b.dataset.size, mask));
      });
      const cta = $('.card__cta', card);
      if (cta) cta.href = orderLink(p);
    });
  }

  /* ---------- Подбор по фигуре: блок на странице ---------- */
  const fitHeight = $('#fitHeight');
  const fitWeight = $('#fitWeight');
  const fitHeightRange = $('#fitHeightRange');
  const fitWeightRange = $('#fitWeightRange');
  const fitApply = $('#fitApply');
  const fitReset = $('#fitReset');
  const fitError = $('#fitError');
  const fitPreviewCount = $('#fitPreviewCount');
  const fitPreviewWord = $('#fitPreviewWord');
  const fitPreviewNote = $('#fitPreviewNote');
  const fitActiveNote = $('#fitActiveNote');
  const searchInput = $('#searchInput');
  const searchClear = $('#searchClear');
  const brandSelect = $('#brandSelect');
  const sizeSelect = $('#sizeSelect');
  const sortSelect = $('#sortSelect');
  const sortQuick = $('#sortQuick');

  function syncSortUI() {
    const val = SORTS.indexOf(state.sort) !== -1 ? state.sort : 'default';
    if (sortSelect) sortSelect.value = val;
    if (sortQuick) {
      $$('.sort-quick__btn', sortQuick).forEach((btn) => {
        const on = btn.dataset.sort === val;
        btn.classList.toggle('is-active', on);
        btn.setAttribute('aria-pressed', on ? 'true' : 'false');
      });
    }
  }

  function updateModeUI() {
    const optMode = isOpt();
    document.body.classList.toggle('is-opt', optMode);
    const dropTotal = PRODUCTS.filter((p) => p.stock && Array.isArray(p.sizes) && p.sizes.length).length;
    const optTotal = PRODUCTS.filter((p) => p.stock && Array.isArray(p.sizes) && p.sizes.length && hasOptPrice(p)).length;
    $$('[data-mode-count="drop"]').forEach((el) => { el.textContent = String(dropTotal); });
    $$('[data-mode-count="opt"]').forEach((el) => { el.textContent = String(optTotal); });
    $$('[data-mode]').forEach((btn) => {
      const on = btn.dataset.mode === state.mode;
      btn.classList.toggle('is-active', on);
      if (btn.getAttribute('role') === 'tab') btn.setAttribute('aria-selected', on ? 'true' : 'false');
      else btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    const banner = $('#optBanner');
    if (banner) banner.hidden = !optMode;
    const title = $('#catalogTitle');
    if (title) {
      title.innerHTML = optMode ? 'Опт <span class="accent">каталог.</span>' : 'Выбирай <span class="accent">своё.</span>';
    }
    const lead = $('#catalog .section-lead');
    if (lead) {
      lead.textContent = optMode
        ? optTotal + ' ' + plural(optTotal, ['модель', 'модели', 'моделей']) + ' с оптовой ценой. Опт от 7 шт. (можно разные товары и модели) или по договорённости — условия подтвердим в Telegram.'
        : dropTotal + ' ' + plural(dropTotal, ['модель', 'модели', 'моделей']) + ', ' + dropTotal + ' в наличии. Реальные размеры в наличии у каждой модели, а все фотографии сняты на складе: открывайте карточку, листайте галерею и копируйте готовое описание.';
    }
  }

  function switchMode(mode, shouldScroll) {
    if (MODES.indexOf(mode) === -1 || state.mode === mode) {
      if (shouldScroll) scrollToCatalog(0);
      return;
    }
    state.mode = mode;
    saveState();
    updateModeUI();
    renderCatalog();
    toast(mode === 'opt' ? 'Опт каталог · от 7 шт. (можно разные товары)' : 'Дроп каталог · цены от 1 шт.');
    if (shouldScroll) scrollToCatalog(0);
  }

  function setRangeFill(range) {
    if (!range) return;
    const min = +range.min;
    const max = +range.max;
    const pct = max > min ? ((+range.value - min) / (max - min)) * 100 : 0;
    range.style.setProperty('--pct', clamp(pct, 0, 100).toFixed(1) + '%');
  }

  function setInvalid(el, invalid) {
    if (!el) return;
    if (invalid) el.setAttribute('aria-invalid', 'true');
    else el.removeAttribute('aria-invalid');
  }

  function showFitError(msg) { if (!fitError) return; fitError.textContent = msg; fitError.hidden = false; }
  function clearFitError() { if (!fitError) return; fitError.hidden = true; fitError.textContent = ''; }
  function setFitApplyDisabled(disabled) { if (fitApply) fitApply.disabled = !!disabled; }

  function syncFitInputs() {
    if (!fitHeight || !fitWeight) return;
    fitHeight.value = state.fit.height;
    fitWeight.value = state.fit.weight;
    fitHeightRange.value = clamp(state.fit.height, SLIDER_RANGE.height.min, SLIDER_RANGE.height.max);
    fitWeightRange.value = clamp(state.fit.weight, SLIDER_RANGE.weight.min, SLIDER_RANGE.weight.max);
    setRangeFill(fitHeightRange);
    setRangeFill(fitWeightRange);
    setInvalid(fitHeight, false);
    setInvalid(fitWeight, false);
    clearFitError();
    setFitApplyDisabled(false);
  }

  function updateFitUI() {
    if (!fitPreviewCount) return;
    const clothes = countClothes(state.fit);
    const total = clothes + SHOES_TOTAL;
    fitPreviewCount.textContent = total;
    fitPreviewWord.textContent = plural(total, ['модель', 'модели', 'моделей']);
    fitPreviewNote.innerHTML = '<b>' + clothes + '</b> ' + plural(clothes, ['модель', 'модели', 'моделей']) + ' одежды + <b>' + SHOES_TOTAL + '</b> ' + plural(SHOES_TOTAL, ['пара', 'пары', 'пар']) + ' обуви подойдут под ваши параметры.';
    fitReset.hidden = !(state.fitActive || state.fitTouched);
    fitActiveNote.hidden = !state.fitActive;
  }

  function onLabInput() {
    const h = parseStrictInt(fitHeight.value);
    const w = parseStrictInt(fitWeight.value);
    const hOk = isValidHeight(h);
    const wOk = isValidWeight(w);
    setInvalid(fitHeight, !hOk);
    setInvalid(fitWeight, !wOk);
    if (!hOk || !wOk) {
      let msg;
      if (!hOk && !wOk) msg = 'Рост — целое число от 130 до 220 см, вес — от 35 до 200 кг.';
      else if (!hOk) msg = 'Рост — целое число от 130 до 220 см.';
      else msg = 'Вес — целое число от 35 до 200 кг.';
      showFitError(msg);
      setFitApplyDisabled(true);
      return;
    }
    state.fit = { height: h, weight: w };
    state.fitTouched = true;
    fitHeightRange.value = clamp(h, SLIDER_RANGE.height.min, SLIDER_RANGE.height.max);
    fitWeightRange.value = clamp(w, SLIDER_RANGE.weight.min, SLIDER_RANGE.weight.max);
    setRangeFill(fitHeightRange);
    setRangeFill(fitWeightRange);
    clearFitError();
    setFitApplyDisabled(false);
    saveState();
    updateFitUI();
    refreshCardsForFit();
  }

  function resetInvalidOnBlur(field) {
    if (!field || field.getAttribute('aria-invalid') !== 'true') return;
    field.value = field === fitHeight ? state.fit.height : state.fit.weight;
    onLabInput();
  }

  function scrollToCatalog(extraDelay) {
    const catalog = $('#catalog');
    if (!catalog) return;
    window.setTimeout(() => {
      catalog.scrollIntoView({ behavior: reduceMotion ? 'auto' : 'smooth', block: 'start' });
    }, extraDelay || 0);
  }

  function applyFit(opts) {
    opts = opts || {};
    if (!isValidHeight(state.fit.height) || !isValidWeight(state.fit.weight)) return;
    state.fitActive = true;
    state.fitTouched = true;
    state.sort = 'default';
    saveState();
    ui.category = 'all';
    ui.query = '';
    ui.brand = 'all';
    ui.size = 'all';
    searchInput.value = '';
    searchClear.hidden = true;
    brandSelect.value = 'all';
    if (sizeSelect) sizeSelect.value = 'all';
    syncSortUI();
    if (opts.fromModal) closeModal();
    syncFitInputs();
    updateFitUI();
    renderCatalog();
    const n = ui.activeProducts.length;
    toast('Подбор применён: ' + n + ' ' + plural(n, ['модель', 'модели', 'моделей']));
    scrollToCatalog(opts.fromModal ? 90 : 20);
  }

  function resetFit() {
    const wasActive = state.fitActive;
    state.fitActive = false;
    state.fitTouched = false;
    state.fit = { height: DEFAULT_FIT.height, weight: DEFAULT_FIT.weight };
    saveState();
    syncFitInputs();
    updateFitUI();
    if (wasActive) renderCatalog();
    else refreshCardsForFit();
    toast('Подбор сброшен');
  }

  function removeFitFilter() {
    if (!state.fitActive) return;
    state.fitActive = false;
    saveState();
    renderCatalog();
    updateFitUI();
  }

  function bindFit() {
    if (!fitHeight || !fitWeight) return;
    fitHeightRange.addEventListener('input', () => {
      fitHeight.value = fitHeightRange.value;
      setRangeFill(fitHeightRange);
      onLabInput();
    });
    fitWeightRange.addEventListener('input', () => {
      fitWeight.value = fitWeightRange.value;
      setRangeFill(fitWeightRange);
      onLabInput();
    });
    fitHeight.addEventListener('input', onLabInput);
    fitWeight.addEventListener('input', onLabInput);
    fitHeight.addEventListener('blur', () => resetInvalidOnBlur(fitHeight));
    fitWeight.addEventListener('blur', () => resetInvalidOnBlur(fitWeight));
    const onEnter = (e) => {
      if (e.key !== 'Enter') return;
      e.preventDefault();
      if (!fitApply.disabled) applyFit();
    };
    fitHeight.addEventListener('keydown', onEnter);
    fitWeight.addEventListener('keydown', onEnter);
    fitApply.addEventListener('click', () => applyFit());
    fitReset.addEventListener('click', resetFit);
  }

  /* ---------- Каталог: поиск, бренд, сортировка, чипы, пустое состояние ---------- */
  function buildBrands() {
    if (!brandSelect) return;
    const brands = Array.from(new Set(PRODUCTS.map((p) => p.brand))).sort((a, b) => a.localeCompare(b, 'ru'));
    const frag = document.createDocumentFragment();
    brands.forEach((b) => {
      const opt = document.createElement('option');
      opt.value = b;
      opt.textContent = b;
      frag.appendChild(opt);
    });
    brandSelect.appendChild(frag);
  }

  function buildSizeOptions() {
    if (!sizeSelect) return;
    const clothes = new Set();
    const shoes = new Set();
    PRODUCTS.forEach((p) => {
      (p.sizes || []).forEach((s) => {
        if (p.cat === 'shoes') shoes.add(s);
        else clothes.add(s);
      });
    });
    const clothesList = Array.from(clothes).sort(compareClothesSize);
    const shoesList = Array.from(shoes).sort((a, b) => (+a) - (+b));
    const frag = document.createDocumentFragment();
    const addGroup = (label, list, format) => {
      if (!list.length) return;
      const group = document.createElement('optgroup');
      group.label = label;
      list.forEach((s) => {
        const opt = document.createElement('option');
        opt.value = s;
        opt.textContent = format(s);
        group.appendChild(opt);
      });
      frag.appendChild(group);
    };
    addGroup('Одежда', clothesList, (s) => s);
    addGroup('Обувь (EU)', shoesList, (s) => 'EU ' + s);
    sizeSelect.appendChild(frag);
  }

  function resetNonFitFilters() {
    ui.query = '';
    ui.brand = 'all';
    ui.category = 'all';
    ui.size = 'all';
    searchInput.value = '';
    searchClear.hidden = true;
    brandSelect.value = 'all';
    if (sizeSelect) sizeSelect.value = 'all';
    renderCatalog();
  }

  function resetAllFilters() {
    const wasFit = state.fitActive;
    ui.query = '';
    ui.brand = 'all';
    ui.category = 'all';
    ui.size = 'all';
    searchInput.value = '';
    searchClear.hidden = true;
    brandSelect.value = 'all';
    if (sizeSelect) sizeSelect.value = 'all';
    state.sort = 'default';
    syncSortUI();
    state.fitActive = false;
    saveState();
    renderCatalog();
    if (wasFit) updateFitUI();
  }

  function bindCatalog() {
    brandSelect.value = 'all';
    if (sizeSelect) sizeSelect.value = 'all';
    syncSortUI();

    sortSelect.addEventListener('change', () => {
      state.sort = sortSelect.value;
      saveState();
      syncSortUI();
      renderCatalog();
    });
    if (sortQuick) {
      sortQuick.addEventListener('click', (e) => {
        const btn = e.target.closest('.sort-quick__btn');
        if (!btn) return;
        const next = state.sort === btn.dataset.sort ? 'default' : btn.dataset.sort;
        state.sort = next;
        saveState();
        syncSortUI();
        renderCatalog();
        if (next === 'price-asc') toast('Сначала самые дешёвые товары');
        else if (next === 'price-desc') toast('Сначала самые дорогие товары');
        else toast('Порядок по каталогу');
      });
    }
    brandSelect.addEventListener('change', () => {
      ui.brand = brandSelect.value;
      renderCatalog();
    });
    if (sizeSelect) {
      sizeSelect.addEventListener('change', () => {
        ui.size = sizeSelect.value;
        renderCatalog();
      });
    }
    searchInput.addEventListener('input', () => {
      ui.query = searchInput.value;
      searchClear.hidden = !searchInput.value;
      renderCatalog();
    });
    searchClear.addEventListener('click', () => {
      searchInput.value = '';
      ui.query = '';
      searchClear.hidden = true;
      renderCatalog();
      searchInput.focus();
    });

    const chips = $('#activeChips');
    if (chips) {
      chips.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-chip]');
        if (!btn) return;
        const key = btn.dataset.chip;
        if (key === 'query') {
          searchInput.value = '';
          ui.query = '';
          searchClear.hidden = true;
          renderCatalog();
          searchInput.focus();
        } else if (key === 'brand') {
          ui.brand = 'all';
          brandSelect.value = 'all';
          renderCatalog();
          brandSelect.focus();
        } else if (key === 'size') {
          ui.size = 'all';
          if (sizeSelect) {
            sizeSelect.value = 'all';
            renderCatalog();
            sizeSelect.focus();
          } else {
            renderCatalog();
          }
        } else if (key === 'fit') {
          removeFitFilter();
        } else {
          resetAllFilters();
        }
      });
    }

    const emptyReset = $('#emptyReset');
    const emptyResetFit = $('#emptyResetFit');
    if (emptyReset) emptyReset.addEventListener('click', () => { resetNonFitFilters(); toast('Фильтры сброшены'); });
    if (emptyResetFit) emptyResetFit.addEventListener('click', () => { removeFitFilter(); toast('Подбор по фигуре снят'); });

    $$('[data-cat-link]').forEach((btn) => {
      btn.addEventListener('click', () => {
        ui.category = btn.dataset.catLink;
        ui.query = '';
        ui.brand = 'all';
        ui.size = 'all';
        searchInput.value = '';
        searchClear.hidden = true;
        brandSelect.value = 'all';
        if (sizeSelect) sizeSelect.value = 'all';
        renderCatalog();
        scrollToCatalog(0);
      });
    });

    grid.addEventListener('click', (e) => {
      const favBtn = e.target.closest('.card__fav');
      if (favBtn) {
        toggleFav(+favBtn.dataset.fav, favBtn);
        return;
      }
      const sizeBtn = e.target.closest('.size-chip');
      if (sizeBtn) {
        const card = sizeBtn.closest('.card');
        const prod = card ? byId.get(+card.dataset.id) : null;
        if (prod) {
          const raw = sizeBtn.dataset.size;
          selectSize(prod, selectedSize(prod) === raw ? null : raw);
        }
        return;
      }
      const openBtn = e.target.closest('[data-open]');
      if (openBtn) {
        const prod = byId.get(+openBtn.dataset.open);
        if (prod) openModal(prod.id, openBtn);
      }
    });

    const openFavoritesView = () => {
      setMenu(false);
      ui.category = ui.category === 'fav' ? 'all' : 'fav';
      renderCatalog();
      scrollToCatalog(0);
    };
    const headerFavBtn = $('#headerFavBtn');
    const mobileFavBtn = $('#mobileFavBtn');
    if (headerFavBtn) headerFavBtn.addEventListener('click', openFavoritesView);
    if (mobileFavBtn) mobileFavBtn.addEventListener('click', openFavoritesView);

    const topSwitch = $('#modeSwitchTop');
    const catSwitch = $('#modeSwitchCatalog');
    if (topSwitch) {
      topSwitch.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-mode]');
        if (btn) switchMode(btn.dataset.mode, true);
      });
    }
    if (catSwitch) {
      catSwitch.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-mode]');
        if (btn) switchMode(btn.dataset.mode, false);
      });
    }
  }

  /* ---------- Тост, меню, скролл, анимации ---------- */
  function toast(msg) {
    const el = $('#toast');
    if (!el) return;
    el.textContent = msg;
    el.classList.add('is-visible');
    window.clearTimeout(ui.toastTimer);
    ui.toastTimer = window.setTimeout(() => el.classList.remove('is-visible'), 2300);
  }

  function setMenu(open) {
    const btn = $('#menuBtn');
    const menu = $('#mobileMenu');
    if (!btn || !menu) return;
    btn.setAttribute('aria-expanded', open ? 'true' : 'false');
    btn.setAttribute('aria-label', open ? 'Закрыть меню' : 'Открыть меню');
    menu.hidden = !open;
  }

  function bindMenu() {
    const btn = $('#menuBtn');
    const menu = $('#mobileMenu');
    if (!btn || !menu) return;
    btn.addEventListener('click', () => setMenu(menu.hidden));
    menu.addEventListener('click', (e) => { if (e.target.closest('a')) setMenu(false); });
    document.addEventListener('click', (e) => {
      if (menu.hidden) return;
      if (e.target.closest('#mobileMenu') || e.target.closest('#menuBtn')) return;
      setMenu(false);
    });
    window.addEventListener('resize', () => { if (window.innerWidth > 1024) setMenu(false); });
  }

  function bindScroll() {
    const header = $('.header');
    const fab = $('#fabOrder');
    let ticking = false;
    const update = () => {
      const y = window.pageYOffset || document.documentElement.scrollTop || 0;
      if (header) header.classList.toggle('is-scrolled', y > 8);
      if (fab) fab.classList.toggle('is-visible', y > 560);
      ticking = false;
    };
    window.addEventListener('scroll', () => {
      if (!ticking) { ticking = true; window.requestAnimationFrame(update); }
    }, { passive: true });
    update();
  }

  function initReveal() {
    const items = $$('.reveal');
    if (!items.length) return;
    if (reduceMotion || !('IntersectionObserver' in window)) {
      items.forEach((el) => el.classList.add('is-visible'));
      return;
    }
    items.forEach((el) => {
      const parent = el.parentElement;
      const idx = parent ? Array.prototype.indexOf.call(parent.children, el) : 0;
      el.style.setProperty('--reveal-delay', Math.min(Math.max(idx, 0), 5) * 65 + 'ms');
    });
    const io = new IntersectionObserver((entries) => {
      entries.forEach((entry) => {
        if (!entry.isIntersecting) return;
        entry.target.classList.add('is-visible');
        io.unobserve(entry.target);
      });
    }, { threshold: 0.12, rootMargin: '0px 0px -6% 0px' });
    items.forEach((el) => io.observe(el));
  }

  function animateCounter(el) {
    const target = +el.dataset.count || 0;
    const spaced = el.dataset.format === 'space';
    const duration = 1500;
    const start = performance.now();
    const frame = (now) => {
      const t = Math.min(1, (now - start) / duration);
      const eased = 1 - Math.pow(1 - t, 3);
      const val = Math.round(target * eased);
      el.textContent = spaced ? groupDigits(val, NBSP) : String(val);
      if (t < 1) window.requestAnimationFrame(frame);
    };
    window.requestAnimationFrame(frame);
  }

  function initCounters() {
    const nums = $$('[data-count]');
    if (!nums.length || reduceMotion || !('IntersectionObserver' in window)) return;
    const io = new IntersectionObserver((entries) => {
      entries.forEach((entry) => {
        if (!entry.isIntersecting) return;
        io.unobserve(entry.target);
        animateCounter(entry.target);
      });
    }, { threshold: 0.45 });
    nums.forEach((el) => io.observe(el));
  }

  /* ---------- Модальное окно товара ---------- */
  const modal = $('#productModal');
  const modalDialog = modal ? $('.modal__dialog', modal) : null;
  const galleryTrack = $('#galleryTrack');
  const galleryThumbs = $('#galleryThumbs');
  const galleryFallback = $('#galleryFallback');
  const galleryBadges = $('#galleryBadges');
  const galleryCounter = $('#galleryCounter');
  const galleryDownload = $('#galleryDownload');
  const galleryPrev = $('#galleryPrev');
  const galleryNext = $('#galleryNext');
  const galleryStage = $('#galleryStage');
  const modalParams = $('#modalParams');
  const modalOrder = $('#modalOrder');
  const modalOrderText = $('#modalOrderText');
  const modalHint = $('#modalHint');

  function currentProduct() { return byId.get(ui.currentId) || null; }
  function slidePath(p, i) { return p.dir + '/' + pad2(i + 1) + '.webp'; }

  function ensureSlide(i) {
    const p = currentProduct();
    if (!p || !galleryTrack) return;
    const slide = galleryTrack.querySelector('.gallery__slide[data-i="' + i + '"]');
    if (!slide) return;
    const img = slide.querySelector('img');
    if (!img || img.dataset.loaded === '1') return;
    img.dataset.loaded = '1';
    slide.classList.add('is-loading');
    const done = () => {
      slide.classList.remove('is-loading');
      slide.classList.add('is-loaded');
    };
    img.addEventListener('load', done, { once: true });
    img.addEventListener('error', done, { once: true });
    img.src = img.dataset.src;
    if (img.complete && img.naturalWidth > 0) done();
  }

  function setGalleryIndex(index, animate) {
    const p = currentProduct();
    if (!p || !p.n || !galleryTrack) return;
    const n = p.n;
    const i = ((index % n) + n) % n;
    ui.galleryIndex = i;
    const transform = 'translate3d(' + (-i * 100) + '%, 0, 0)';
    if (animate === false) {
      galleryTrack.style.transition = 'none';
      galleryTrack.style.transform = transform;
      void galleryTrack.offsetWidth;
      galleryTrack.style.transition = '';
    } else {
      galleryTrack.style.transform = transform;
    }
    ensureSlide(i);
    ensureSlide((i - 1 + n) % n);
    ensureSlide((i + 1) % n);
    if (galleryCounter) galleryCounter.textContent = (i + 1) + ' / ' + n;
    if (galleryDownload) {
      galleryDownload.href = slidePath(p, i);
      galleryDownload.download = 'STREET.SHOP-' + p.art + '-' + pad2(i + 1) + '.webp';
      galleryDownload.hidden = false;
    }
    if (galleryThumbs) {
      $$('.gallery__thumb', galleryThumbs).forEach((th) => {
        const on = +th.dataset.i === i;
        th.classList.toggle('is-active', on);
        th.setAttribute('aria-current', on ? 'true' : 'false');
      });
      const active = $('.gallery__thumb.is-active', galleryThumbs);
      if (active && !galleryThumbs.hidden) {
        const left = active.offsetLeft;
        const right = left + active.offsetWidth;
        const viewLeft = galleryThumbs.scrollLeft;
        const viewRight = viewLeft + galleryThumbs.clientWidth;
        if (left < viewLeft + 4) galleryThumbs.scrollLeft = Math.max(0, left - 10);
        else if (right > viewRight - 4) galleryThumbs.scrollLeft = right - galleryThumbs.clientWidth + 10;
      }
    }
  }

  function buildGallery(p) {
    if (!galleryTrack) return;
    ui.galleryIndex = 0;
    const has = p.n > 0;
    if (galleryFallback) galleryFallback.hidden = has;
    galleryTrack.hidden = !has;
    if (galleryPrev) galleryPrev.hidden = !has || p.n <= 1;
    if (galleryNext) galleryNext.hidden = !has || p.n <= 1;
    if (galleryBadges) {
      galleryBadges.innerHTML = '<span class="gallery__badge">' + esc(catLabel(p.cat)) + '</span>'
        + (p.stock ? '' : '<span class="gallery__badge gallery__badge--out">Нет в наличии</span>');
    }
    if (!has) {
      galleryTrack.innerHTML = '';
      galleryTrack.style.transition = 'none';
      galleryTrack.style.transform = 'translate3d(0, 0, 0)';
      if (galleryThumbs) { galleryThumbs.innerHTML = ''; galleryThumbs.hidden = true; }
      if (galleryCounter) galleryCounter.textContent = 'Скоро закончим фотосет';
      if (galleryDownload) {
        galleryDownload.hidden = true;
        galleryDownload.removeAttribute('href');
        galleryDownload.removeAttribute('download');
      }
      return;
    }
    let slides = '';
    let thumbs = '';
    for (let i = 0; i < p.n; i++) {
      const path = slidePath(p, i);
      slides += '<figure class="gallery__slide" data-i="' + i + '"><img data-src="' + path + '" alt="' + esc(p.name) + ' — фото ' + (i + 1) + ' из ' + p.n + '" draggable="false"></figure>';
      thumbs += '<button class="gallery__thumb" type="button" data-i="' + i + '" aria-label="Фото ' + (i + 1) + ' из ' + p.n + '" aria-current="false"><img src="' + path + '" alt="" loading="lazy" decoding="async"></button>';
    }
    galleryTrack.innerHTML = slides;
    if (galleryThumbs) {
      galleryThumbs.innerHTML = thumbs;
      galleryThumbs.hidden = p.n <= 1;
      galleryThumbs.scrollLeft = 0;
    }
    galleryTrack.style.transition = 'none';
    galleryTrack.style.transform = 'translate3d(0, 0, 0)';
    void galleryTrack.offsetWidth;
    galleryTrack.style.transition = '';
    setGalleryIndex(0, false);
  }

  function syncModalFav(p, pop) {
    const btn = $('#modalFavBtn');
    const lbl = $('#modalFavLabel');
    if (!btn || !p) return;
    const favOn = isFav(p.id);
    btn.classList.toggle('is-fav', favOn);
    btn.setAttribute('aria-pressed', favOn ? 'true' : 'false');
    btn.setAttribute('aria-label', (favOn ? 'Убрать из избранного: ' : 'Добавить в избранное: ') + p.name);
    if (lbl) lbl.textContent = favOn ? 'В избранном' : 'В избранное';
    if (pop && favOn) triggerHeartPop(btn);
  }

  function copyTextToClipboard(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text).catch(() => fallbackCopy(text));
    }
    return fallbackCopy(text);
  }

  function fallbackCopy(text) {
    return new Promise((resolve, reject) => {
      try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.setAttribute('readonly', '');
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        ta.style.pointerEvents = 'none';
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand('copy');
        document.body.removeChild(ta);
        if (ok) resolve();
        else reject(new Error('copy failed'));
      } catch (err) {
        reject(err);
      }
    });
  }

  function fillModalInfo(p) {
    const set = (sel, val) => { const el = $(sel); if (el) el.textContent = val; };
    set('#modalBrand', p.brand);
    set('#modalArt', p.art);
    set('#modalTitle', p.name);
    syncModalFav(p, false);
    const status = $('#modalStatus');
    if (status) {
      status.className = 'modal__status ' + (p.stock ? 'is-in' : 'is-out');
      status.textContent = p.stock ? 'В наличии' : 'Нет в наличии — уточните в Telegram';
    }
    set('#modalDesc', p.desc);
    const feats = $('#modalFeats');
    if (feats) {
      feats.innerHTML = p.feats.map((f) => '<li><svg class="ico" aria-hidden="true"><use href="#i-check"></use></svg><span>' + esc(f) + '</span></li>').join('');
    }
    const adDetails = $('#modalAdDetails');
    const adText = $('#modalAdText');
    const adCopyBtn = $('#modalAdCopy');
    const adCopyText = $('#modalAdCopyText');
    if (adDetails) {
      adDetails.open = false;
      adDetails.hidden = !p.adDesc;
    }
    if (adText) adText.textContent = p.adDesc || '';
    const optMode = isOpt() && hasOptPrice(p);
    const adBadge = $('.ad-desc__badge', adDetails || document);
    if (adBadge) adBadge.textContent = optMode ? 'Для дропа' : 'Для дроперов';
    if (adCopyBtn) adCopyBtn.classList.remove('is-copied');
    if (adCopyText) adCopyText.textContent = 'Скопировать описание';
    window.clearTimeout(ui.copyTimer);
    set('#modalPrice', fmtPrice(optMode ? p.optPrice : p.price));
    const hasOld = !optMode && !!(p.stock && p.old && p.old > p.price);
    const oldEl = $('#modalOld');
    if (oldEl) { oldEl.hidden = !hasOld; oldEl.textContent = hasOld ? fmtPrice(p.old) : ''; }
    const discEl = $('#modalDiscount');
    if (discEl) {
      const disc = hasOld ? discountPct(p) : 0;
      discEl.hidden = !(hasOld && disc > 0);
      discEl.textContent = DASH_MINUS + disc + '%';
    }
    const optTagEl = $('#modalOptTag');
    if (optTagEl) optTagEl.hidden = !optMode;
    const dropRefEl = $('#modalDropRef');
    if (dropRefEl) {
      dropRefEl.hidden = !optMode;
      dropRefEl.textContent = optMode ? 'Дроп (1 шт.): ' + fmtPrice(p.price) : '';
    }
  }

  function modalHintText(p) {
    const size = selectedSize(p);
    let params;
    if (p.cat === 'shoes') {
      params = size != null ? 'размер EU ' + size : 'размер — уточнить';
    } else {
      params = size != null ? 'размер ' + size : 'размер — уточнить';
      if (state.fitTouched) params += ', рост ' + state.fit.height + ' см, вес ' + state.fit.weight + ' кг';
    }
    if (!p.stock) return 'Товара нет в наличии — уточним, не появился ли он снова. В сообщение подставим: ' + params + '.';
    return 'В сообщение подставим: ' + params + '.';
  }

  function updateModalOrder(p) {
    if (!modalOrder) return;
    const optMode = isOpt() && hasOptPrice(p);
    modalOrder.href = orderLink(p);
    modalOrder.classList.toggle('btn--lime', !!p.stock);
    modalOrder.classList.toggle('btn--out', !p.stock);
    if (modalOrderText) modalOrderText.textContent = !p.stock ? 'Уточнить наличие в Telegram' : (optMode ? 'Уточнить опт в Telegram' : 'Заказать в Telegram');
    if (modalHint) modalHint.textContent = (optMode ? 'Опт от 7 шт. (можно разные модели) или по договорённости. ' : '') + modalHintText(p);
  }

  function modalFitNoteText(p) {
    const h = state.fit.height;
    const w = state.fit.weight;
    if (!state.fitTouched) {
      return { cls: '', text: 'Укажите рост и вес и нажмите «Применить» — подсветим подходящие размеры среди доступных и подставим параметры в заказ.' };
    }
    const recs = recommendedSizes(p);
    if (recs.length) {
      return {
        cls: 'is-ok',
        text: 'Подходит: рост ' + h + ' см, вес ' + w + ' кг. Рекомендуемые размеры: ' + recs.join(', ') + '.'
      };
    }
    return {
      cls: 'is-bad',
      text: 'При росте ' + h + ' см и весе ' + w + ' кг подходящего размера среди доступных нет — менеджер предложит альтернативу в Telegram.'
        + (state.fitActive ? ' После закрытия карточки модель скроется из подбора.' : '')
    };
  }

  function updateModalFitNote(p, override) {
    const note = $('#modalFitNote');
    if (!note) return;
    if (override) {
      note.className = 'fit-mini__note' + (override.cls ? ' ' + override.cls : '');
      note.textContent = override.text;
      return;
    }
    const res = modalFitNoteText(p);
    note.className = 'fit-mini__note' + (res.cls ? ' ' + res.cls : '');
    note.textContent = res.text;
  }

  function updateModalShowFit() {
    const btn = $('#modalShowFit');
    if (!btn) return;
    btn.hidden = !(state.fitTouched && !state.fitActive);
  }

  function sizeHintText(p) {
    const isShoes = p.cat === 'shoes';
    const size = selectedSize(p);
    if (size == null) {
      return isShoes
        ? 'Сомневаетесь в размере? Оставьте «Уточнить размер» — менеджер поможет.'
        : 'Выберите размер из наличия или оставьте «Уточнить размер» — менеджер поможет.';
    }
    const rec = state.fitTouched && !isShoes && sizeIsRecommended(p, size);
    return (isShoes ? 'Выбран размер EU ' : 'Выбран размер ') + size + (rec ? ' — подходит под ваши параметры.' : ' — он попадёт в сообщение.');
  }

  function buildModalParams(p) {
    if (!modalParams) return;
    const isShoes = p.cat === 'shoes';
    const sizes = p.sizes || [];
    let html = '';
    if (sizes.length) {
      const sel = selectedSize(p);
      const canRec = !isShoes && state.fitTouched;
      const mask = canRec ? fitMask(state.fit.height, state.fit.weight) : 0;
      const chips = sizes.map((s) => sizeButtonHTML(p, s, canRec && sizeIsRecommended(p, s, mask))).join('');
      const right = isShoes
        ? 'в наличии: ' + sizes.join(', ')
        : 'в наличии: ' + sizes.length + ' ' + plural(sizes.length, ['размер', 'размера', 'размеров']);
      html += '<div class="params params--sizes">'
        + '<div class="params__title"><strong>' + (isShoes ? 'Выберите размер (EU)' : 'Выберите размер') + '</strong><span>' + esc(right) + '</span></div>'
        + '<div class="size-chips" role="group" aria-label="' + (isShoes ? 'Доступные размеры обуви (EU)' : 'Доступные размеры одежды') + '">'
        + chips
        + '<button class="size-chip size-chip--unknown' + (sel == null ? ' is-active' : '') + '" type="button" data-size="unknown" aria-pressed="' + (sel == null ? 'true' : 'false') + '">Уточнить размер</button>'
        + '</div>'
        + '<p class="params__hint' + (sel != null ? ' is-ok' : '') + '" id="sizeHint">' + esc(sizeHintText(p)) + '</p>'
        + '</div>';
    } else {
      html += '<div class="params params--sizes params--empty">'
        + '<div class="params__title"><strong>Размеры</strong><span>сейчас нет в наличии</span></div>'
        + '<p class="params__hint">Ни один размер сейчас не доступен. Напишите в Telegram — менеджер проверит наличие и предложит альтернативу.</p>'
        + '</div>';
    }
    if (!isShoes) {
      html += '<div class="params params--fit">'
        + '<div class="params__title"><strong>Подбор по росту и весу</strong><span>подсказка</span></div>'
        + '<div class="fit-mini__row">'
        + '<label class="mini-field"><span>Рост</span><span class="mini-input"><input id="modalHeight" type="number" inputmode="numeric" min="130" max="220" step="1" value="' + state.fit.height + '" autocomplete="off"><em>см</em></span></label>'
        + '<label class="mini-field"><span>Вес</span><span class="mini-input"><input id="modalWeight" type="number" inputmode="numeric" min="35" max="200" step="1" value="' + state.fit.weight + '" autocomplete="off"><em>кг</em></span></label>'
        + '<button class="btn btn--dark btn--sm" id="modalFitApply" type="button">Применить</button>'
        + '</div>'
        + '<p class="fit-mini__note" id="modalFitNote" aria-live="polite"></p>'
        + '<button class="mini-link" id="modalShowFit" type="button" hidden><svg class="ico" aria-hidden="true"><use href="#i-sliders"></use></svg><span>Показать подходящие вещи в каталоге</span></button>'
        + '</div>';
    }
    modalParams.innerHTML = html;
    if (!isShoes) {
      updateModalFitNote(p);
      updateModalShowFit();
    }
  }

  function syncModalSizeUI(p) {
    if (!modalParams) return;
    const size = selectedSize(p);
    const canRec = p.cat !== 'shoes' && state.fitTouched;
    const mask = canRec ? fitMask(state.fit.height, state.fit.weight) : 0;
    $$('.size-chip', modalParams).forEach((b) => {
      const raw = b.dataset.size;
      const on = raw === 'unknown' ? size == null : raw === size;
      b.classList.toggle('is-active', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
      if (raw !== 'unknown') b.classList.toggle('is-rec', !!canRec && sizeIsRecommended(p, raw, mask));
    });
    const hint = $('#sizeHint');
    if (hint) {
      hint.textContent = sizeHintText(p);
      hint.classList.toggle('is-ok', size != null);
    }
    updateModalOrder(p);
  }

  function applyModalFit() {
    const p = currentProduct();
    if (!p) return;
    const hEl = $('#modalHeight');
    const wEl = $('#modalWeight');
    if (!hEl || !wEl) return;
    const h = parseStrictInt(hEl.value);
    const w = parseStrictInt(wEl.value);
    const hOk = isValidHeight(h);
    const wOk = isValidWeight(w);
    setInvalid(hEl, !hOk);
    setInvalid(wEl, !wOk);
    if (!hOk || !wOk) {
      const msg = !hOk && !wOk
        ? 'Укажите целые числа: рост 130–220 см, вес 35–200 кг.'
        : (!hOk ? 'Укажите рост целым числом от 130 до 220 см.' : 'Укажите вес целым числом от 35 до 200 кг.');
      updateModalFitNote(p, { cls: 'is-bad', text: msg });
      return;
    }
    hEl.value = h;
    wEl.value = w;
    state.fit = { height: h, weight: w };
    state.fitTouched = true;
    saveState();
    syncFitInputs();
    updateFitUI();
    if (state.fitActive) renderCatalog();
    else refreshCardsForFit();
    updateModalFitNote(p);
    updateModalShowFit();
    syncModalSizeUI(p);
    updateModalOrder(p);
    toast('Параметры сохранены: ' + h + ' см, ' + w + ' кг');
  }

  function selectSize(p, size) {
    if (!p) return;
    if (size == null) {
      delete state.sizes[p.id];
    } else {
      const val = String(size);
      if (!Array.isArray(p.sizes) || p.sizes.indexOf(val) === -1) return;
      state.sizes[p.id] = val;
    }
    saveState();
    const card = grid.querySelector('.card[data-id="' + p.id + '"]');
    if (card) {
      const cur = selectedSize(p);
      $$('.size-chip', card).forEach((b) => {
        const on = cur != null && b.dataset.size === cur;
        b.classList.toggle('is-active', on);
        b.setAttribute('aria-pressed', on ? 'true' : 'false');
      });
      const cta = $('.card__cta', card);
      if (cta) cta.href = orderLink(p);
    }
    if (ui.currentId === p.id && modal && !modal.hidden) syncModalSizeUI(p);
    toast(size == null ? 'Размер уточним в Telegram' : (p.cat === 'shoes' ? 'Выбран размер EU ' + size : 'Выбран размер ' + size));
  }

  function openModal(id, trigger) {
    if (!modal) return;
    const p = byId.get(id);
    if (!p) return;
    window.clearTimeout(ui.closeTimer);
    ui.closeTimer = null;
    ui.currentId = id;
    ui.modalLastFocus = trigger || document.activeElement;
    setMenu(false);
    buildGallery(p);
    fillModalInfo(p);
    buildModalParams(p);
    updateModalOrder(p);
    const info = $('.modal__info', modal);
    if (info) info.scrollTop = 0;
    const layout = $('.modal__layout', modal);
    if (layout) layout.scrollTop = 0;
    modal.hidden = false;
    document.documentElement.classList.add('modal-open');
    document.body.classList.add('modal-open');
    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(() => {
        modal.classList.add('is-open');
        if (modalDialog) modalDialog.focus({ preventScroll: true });
      });
    });
  }

  function closeModal() {
    if (!modal || modal.hidden) return;
    modal.classList.remove('is-open');
    document.documentElement.classList.remove('modal-open');
    document.body.classList.remove('modal-open');
    window.clearTimeout(ui.closeTimer);
    const back = ui.modalLastFocus;
    ui.modalLastFocus = null;
    ui.closeTimer = window.setTimeout(() => {
      modal.hidden = true;
      ui.closeTimer = null;
      if (galleryTrack) galleryTrack.innerHTML = '';
      if (galleryThumbs) galleryThumbs.innerHTML = '';
      ui.currentId = null;
      if (back && typeof back.focus === 'function' && document.contains(back)) {
        try { back.focus({ preventScroll: true }); } catch (err) {}
      }
    }, reduceMotion ? 10 : 340);
  }

  function isFormField(el) {
    if (!el) return false;
    const tag = el.tagName;
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable;
  }

  function trapFocus(e) {
    const dialog = modalDialog;
    if (!dialog) return;
    const focusables = $$('a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])', dialog)
      .filter((el) => !el.hidden && el.offsetParent !== null);
    if (!focusables.length) { e.preventDefault(); dialog.focus(); return; }
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    const active = document.activeElement;
    if (e.shiftKey) {
      if (active === first || active === dialog || !dialog.contains(active)) { e.preventDefault(); last.focus(); }
    } else if (active === last || !dialog.contains(active)) {
      e.preventDefault();
      first.focus();
    }
  }

  function bindModal() {
    if (!modal) return;
    const closeBtn = $('#modalClose');
    if (closeBtn) closeBtn.addEventListener('click', closeModal);
    const modalFavBtn = $('#modalFavBtn');
    if (modalFavBtn) {
      modalFavBtn.addEventListener('click', () => {
        const p = currentProduct();
        if (p) toggleFav(p.id, modalFavBtn);
      });
    }
    const modalAdCopy = $('#modalAdCopy');
    if (modalAdCopy) {
      modalAdCopy.addEventListener('click', () => {
        const p = currentProduct();
        if (!p || !p.adDesc) return;
        const lbl = $('#modalAdCopyText');
        copyTextToClipboard(p.adDesc).then(() => {
          modalAdCopy.classList.add('is-copied');
          if (lbl) lbl.textContent = 'Скопировано!';
          toast('Описание скопировано — можно вставлять в объявление');
          window.clearTimeout(ui.copyTimer);
          ui.copyTimer = window.setTimeout(() => {
            modalAdCopy.classList.remove('is-copied');
            if (lbl) lbl.textContent = 'Скопировать описание';
          }, 2200);
        }).catch(() => {
          toast('Не удалось скопировать — выделите текст вручную');
        });
      });
    }
    const backdrop = $('.modal__backdrop', modal);
    if (backdrop) backdrop.addEventListener('click', closeModal);
    if (galleryPrev) galleryPrev.addEventListener('click', () => setGalleryIndex(ui.galleryIndex - 1, true));
    if (galleryNext) galleryNext.addEventListener('click', () => setGalleryIndex(ui.galleryIndex + 1, true));
    if (galleryThumbs) {
      galleryThumbs.addEventListener('click', (e) => {
        const th = e.target.closest('.gallery__thumb');
        if (!th) return;
        setGalleryIndex(+th.dataset.i, true);
      });
    }
    if (galleryStage) {
      galleryStage.addEventListener('pointerdown', (e) => {
        if (e.pointerType === 'mouse' && e.button !== 0) return;
        if (e.target.closest('button, a')) return;
        ui.galleryPointer = { id: e.pointerId, x: e.clientX, y: e.clientY };
      });
      const endSwipe = (e) => {
        const start = ui.galleryPointer;
        if (!start || e.pointerId !== start.id) return;
        ui.galleryPointer = null;
        const p = currentProduct();
        if (!p || p.n < 2) return;
        const dx = e.clientX - start.x;
        const dy = e.clientY - start.y;
        if (Math.abs(dx) > 42 && Math.abs(dx) > Math.abs(dy) * 1.2) {
          setGalleryIndex(ui.galleryIndex + (dx < 0 ? 1 : -1), true);
        }
      };
      galleryStage.addEventListener('pointerup', endSwipe);
      galleryStage.addEventListener('pointercancel', () => { ui.galleryPointer = null; });
    }
    if (modalParams) {
      modalParams.addEventListener('click', (e) => {
        const p = currentProduct();
        if (!p) return;
        if (e.target.closest('#modalFitApply')) { applyModalFit(); return; }
        if (e.target.closest('#modalShowFit')) { applyFit({ fromModal: true }); return; }
        const chip = e.target.closest('.size-chip');
        if (chip) {
          const raw = chip.dataset.size;
          selectSize(p, raw === 'unknown' ? null : raw);
        }
      });
      modalParams.addEventListener('input', (e) => {
        if (e.target && (e.target.id === 'modalHeight' || e.target.id === 'modalWeight')) setInvalid(e.target, false);
      });
      modalParams.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && e.target && (e.target.id === 'modalHeight' || e.target.id === 'modalWeight')) {
          e.preventDefault();
          applyModalFit();
        }
      });
    }
    document.addEventListener('keydown', (e) => {
      if (!modal.hidden) {
        if (e.key === 'Escape') { e.preventDefault(); closeModal(); return; }
        if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && !isFormField(e.target)) {
          const p = currentProduct();
          if (p && p.n > 1) {
            e.preventDefault();
            setGalleryIndex(ui.galleryIndex + (e.key === 'ArrowRight' ? 1 : -1), true);
          }
          return;
        }
        if (e.key === 'Tab') trapFocus(e);
        return;
      }
      if (e.key === 'Escape') {
        const menu = $('#mobileMenu');
        const btn = $('#menuBtn');
        if (menu && !menu.hidden) { setMenu(false); if (btn) btn.focus(); }
      }
    });
  }

  /* ---------- Live-обновление наличия, размеров и цен ---------- */
  const LIVE_SAFE_SIZE_RE = /^[A-Za-z0-9А-Яа-яЁё().\s/-]+$/;
  const liveState = {
    lastFetchAt: 0,
    inFlight: false,
    timer: null,
    endpoint: '',
    pollMs: 60000
  };

  function isSafeLiveEndpoint(raw) {
    if (typeof raw !== 'string') return false;
    const s = raw.trim();
    if (!s) return false;
    try {
      const u = new URL(s, window.location.href);
      if (u.protocol === 'https:') return true;
      if (u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost')) return true;
      return false;
    } catch (err) {
      return false;
    }
  }

  function calcProductFit(p) {
    if (p.cat === 'shoes') return undefined;
    if (!p.stock || !Array.isArray(p.sizes) || !p.sizes.length) return 0;
    let mask = 0;
    for (let i = 0; i < p.sizes.length; i++) {
      const bit = SIZE_BITS[sizeToken(p.sizes[i])];
      if (bit != null) mask |= (1 << bit);
    }
    return mask;
  }

  function rebuildAdDescForLive(p) {
    if (!p.adDesc) return;
    const priceStr = fmtPriceText(p.price);
    const lines = String(p.adDesc).split('\n');
    const updated = lines.map((line, idx) => {
      if (idx === 0 && line.indexOf(' — ') !== -1) {
        return p.name + ' — ' + priceStr;
      }
      if (/^Цена:\s*/.test(line)) {
        return 'Цена: ' + priceStr;
      }
      if (/^Размеры(\s+в\s+наличии(\s*\(EU\))?)?:\s*/.test(line)) {
        if (p.stock && Array.isArray(p.sizes) && p.sizes.length) {
          return (p.cat === 'shoes' ? 'Размеры в наличии (EU): ' : 'Размеры в наличии: ') + p.sizes.join(', ');
        }
        return 'Размеры: уточняйте в сообщениях';
      }
      return line;
    });
    p.adDesc = updated.join('\n');
  }

  function rebuildSizeOptionsKeepSelection() {
    if (!sizeSelect) return;
    const prev = ui.size;
    Array.prototype.slice.call(sizeSelect.querySelectorAll('optgroup')).forEach((g) => g.remove());
    while (sizeSelect.options.length > 1) sizeSelect.remove(1);
    buildSizeOptions();
    const exists = prev === 'all' || Array.prototype.slice.call(sizeSelect.options).some((o) => o.value === prev);
    ui.size = exists ? prev : 'all';
    sizeSelect.value = ui.size;
  }

  function updateInStockIndicators() {
    const inStock = PRODUCTS.filter((p) => p.stock).length;
    const total = PRODUCTS.length;
    const miniVal = document.querySelector('.hero__mini > div:nth-child(3) dt');
    if (miniVal) miniVal.textContent = String(inStock);
    const statsVal = document.querySelector('.stats__grid .stat:nth-child(2) .stat__num');
    if (statsVal) {
      statsVal.dataset.count = String(inStock);
      statsVal.textContent = String(inStock);
    }
    const lead = document.querySelector('#catalog .section-lead');
    if (lead) {
      lead.textContent = total + ' ' + plural(total, ['модель', 'модели', 'моделей']) + ', ' + inStock + ' в наличии. Реальные размеры в наличии у каждой модели, а все фотографии сняты на складе: открывайте карточку, листайте галерею и копируйте готовое описание.';
    }
  }

  function setLivePill(updatedAtIso, stale) {
    const pill = $('#liveStatus');
    const txt = $('#liveStatusText');
    if (!pill || !txt) return;
    let timeStr = '';
    try {
      const dt = new Date(updatedAtIso);
      if (!Number.isNaN(dt.getTime())) {
        timeStr = pad2(dt.getHours()) + ':' + pad2(dt.getMinutes());
      }
    } catch (err) {}
    pill.hidden = false;
    pill.classList.toggle('is-stale', !!stale);
    if (stale) txt.textContent = timeStr ? 'Кэш · ' + timeStr : 'Кэш наличия';
    else txt.textContent = timeStr ? 'Live · ' + timeStr : 'Live наличие';
  }

  function sameArray(a, b) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  }

  function applyLiveSnapshot(payload) {
    if (!payload || typeof payload !== 'object' || !payload.items || typeof payload.items !== 'object' || Array.isArray(payload.items)) {
      return false;
    }
    const staged = [];
    let validInStock = 0;
    const keys = Object.keys(payload.items);
    for (let i = 0; i < keys.length; i++) {
      const art = keys[i];
      const p = byArt.get(art);
      if (!p) continue;
      const raw = payload.items[art];
      if (!raw || typeof raw !== 'object') continue;
      if (typeof raw.stock !== 'boolean') continue;
      if (!Number.isInteger(raw.price) || raw.price < 500 || raw.price > 150000) continue;
      if (!Array.isArray(raw.sizes)) continue;
      const cleanSizes = [];
      const seen = new Set();
      let badSize = false;
      for (let j = 0; j < raw.sizes.length; j++) {
        const s = typeof raw.sizes[j] === 'string' ? raw.sizes[j].trim() : '';
        if (!s || s.length > 20 || !LIVE_SAFE_SIZE_RE.test(s)) { badSize = true; break; }
        if (!seen.has(s)) { seen.add(s); cleanSizes.push(s); }
      }
      if (badSize || cleanSizes.length > 24) continue;
      const finalSizes = raw.stock ? cleanSizes : [];
      if (raw.stock) validInStock++;
      staged.push({ p, stock: raw.stock, sizes: finalSizes, price: raw.price });
    }

    // Клиентский circuit breaker: игнорируем неполный или аномальный ответ
    const minValid = Math.max(10, Math.floor(PRODUCTS.length * 0.5));
    if (staged.length < minValid || validInStock === 0) return false;

    let changedCount = 0;
    let currentModalChanged = false;
    let droppedSelectedSize = false;
    for (let i = 0; i < staged.length; i++) {
      const u = staged[i];
      const p = u.p;
      if (p.stock !== u.stock || p.price !== u.price || !sameArray(p.sizes, u.sizes)) {
        p.stock = u.stock;
        p.sizes = u.sizes;
        p.price = u.price;
        if (p.cat !== 'shoes') p.fit = calcProductFit(p);
        rebuildAdDescForLive(p);
        if (state.sizes[p.id] && u.sizes.indexOf(state.sizes[p.id]) === -1) {
          delete state.sizes[p.id];
          droppedSelectedSize = true;
        }
        changedCount++;
        if (ui.currentId === p.id) currentModalChanged = true;
      }
    }

    if (droppedSelectedSize) saveState();
    setLivePill(payload.updatedAt, payload.stale === true);

    if (changedCount > 0) {
      rebuildSizeOptionsKeepSelection();
      updateInStockIndicators();
      updateFitUI();
      renderCatalog();
      if (currentModalChanged && modal && !modal.hidden) {
        const cur = currentProduct();
        if (cur) {
          fillModalInfo(cur);
          buildModalParams(cur);
          updateModalOrder(cur);
        }
      }
      if (droppedSelectedSize) toast('Некоторые размеры закончились — проверьте выбор');
    }
    return true;
  }

  function fetchLiveUpdate() {
    if (!liveState.endpoint || liveState.inFlight) return;
    liveState.inFlight = true;
    liveState.lastFetchAt = Date.now();
    const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    const timeoutId = ctrl ? window.setTimeout(() => ctrl.abort(), 8000) : null;
    const opts = {
      method: 'GET',
      mode: 'cors',
      credentials: 'omit',
      cache: 'no-store',
      headers: { Accept: 'application/json' }
    };
    if (ctrl) opts.signal = ctrl.signal;
    window.fetch(liveState.endpoint, opts)
      .then((res) => (res && res.ok ? res.json() : null))
      .then((data) => { if (data) applyLiveSnapshot(data); })
      .catch(() => { /* Тихий откат на встроенный каталог data.js */ })
      .finally(() => {
        if (timeoutId) window.clearTimeout(timeoutId);
        liveState.inFlight = false;
      });
  }

  function initLiveSync() {
    const cfg = window.ST_SHOP_LIVE_CONFIG;
    if (!cfg || !isSafeLiveEndpoint(cfg.endpoint)) return;
    liveState.endpoint = cfg.endpoint.trim();
    const rawPoll = Number.parseInt(String(cfg.pollMs || 60000), 10);
    liveState.pollMs = Number.isFinite(rawPoll) ? clamp(rawPoll, 30000, 600000) : 60000;
    fetchLiveUpdate();
    liveState.timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') fetchLiveUpdate();
    }, liveState.pollMs);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && Date.now() - liveState.lastFetchAt >= liveState.pollMs) {
        fetchLiveUpdate();
      }
    });
  }

  /* ---------- Запуск ---------- */
  function init() {
    buildBrands();
    buildSizeOptions();
    initPills();
    syncFitInputs();
    bindFit();
    bindCatalog();
    bindModal();
    bindMenu();
    bindScroll();
    updateFitUI();
    initReveal();
    initCounters();
    updateModeUI();
    renderCatalog();
    initLiveSync();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
