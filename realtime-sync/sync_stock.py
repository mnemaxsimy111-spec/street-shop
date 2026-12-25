#!/usr/bin/env python3
"""
STREET.SHOP — безопасная автосинхронизация наличия, размеров и цен.
Читает URL поставщика и карту соответствий ТОЛЬКО из переменных окружения / Secrets.
Никогда не логирует URL, закупочные цены, контакты или внутренние ID.
"""
import json
import os
import re
import sys
import time
import urllib.request

REPO_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..'))
DATA_JS_PATH = os.path.join(REPO_ROOT, 'assets', 'data.js')
INDEX_HTML_PATH = os.path.join(REPO_ROOT, 'index.html')

SIZE_BITS = {'XS': 0, 'S': 1, 'M': 2, 'L': 3, 'XL': 4, 'XXL': 5, 'XXXL': 6}
SAFE_SIZE_RE = re.compile(r'^[A-Za-z0-9А-Яа-яЁё().\s/-]+$')
SAFE_ART_RE = re.compile(r'^ST-\d{3,5}$')
MIN_PRICE = 500
MAX_PRICE = 150000
FETCH_TIMEOUT = 15


def size_token(label):
    m = re.match(r'^([A-Za-z]+)', str(label).strip())
    return m.group(1).upper() if m else ''


def calc_fit(cat, stock, sizes):
    if cat == 'shoes':
        return None
    if not stock or not sizes:
        return 0
    mask = 0
    for s in sizes:
        tok = size_token(s)
        if tok in SIZE_BITS:
            mask |= (1 << SIZE_BITS[tok])
    return mask


def fmt_rub(n):
    return f'{int(n):,}'.replace(',', ' ') + ' ₽'


def sanitize_sizes(raw_sizes):
    if not isinstance(raw_sizes, list):
        return []
    out = []
    seen = set()
    for entry in raw_sizes:
        if not isinstance(entry, dict) or entry.get('available') is not True:
            continue
        s = str(entry.get('size', '')).strip()
        if not s or len(s) > 20 or not SAFE_SIZE_RE.match(s) or s in seen:
            continue
        seen.add(s)
        out.append(s)
        if len(out) >= 24:
            break
    return out


def rebuild_ad_desc(p):
    ad = p.get('adDesc')
    if not ad:
        return
    price_str = fmt_rub(p['price'])
    lines = str(ad).split('\n')
    new_lines = []
    for idx, line in enumerate(lines):
        if idx == 0 and ' — ' in line:
            new_lines.append(f'{p["name"]} — {price_str}')
        elif re.match(r'^Цена:\s*', line):
            new_lines.append(f'Цена: {price_str}')
        elif re.match(r'^Размеры(\s+в\s+наличии(\s*\(EU\))?)?:\s*', line):
            if p['stock'] and p.get('sizes'):
                label = 'Размеры в наличии (EU): ' if p['cat'] == 'shoes' else 'Размеры в наличии: '
                new_lines.append(label + ', '.join(p['sizes']))
            else:
                new_lines.append('Размеры: уточняйте в сообщениях')
        else:
            new_lines.append(line)
    p['adDesc'] = '\n'.join(new_lines)


def load_item_map():
    merged = {}
    chunks = [os.environ.get('ITEM_MAP_JSON', '')]
    for i in range(1, 11):
        chunks.append(os.environ.get(f'ITEM_MAP_PART_{i}', ''))
    for raw in chunks:
        raw = raw.strip()
        if not raw:
            continue
        parsed = json.loads(raw)
        if not isinstance(parsed, dict):
            continue
        for art, uid in parsed.items():
            if SAFE_ART_RE.match(str(art)) and isinstance(uid, str) and uid.strip():
                merged[str(art)] = uid.strip()
    return merged


def fetch_upstream(api_url):
    if not api_url.startswith('https://'):
        print('config_error: invalid_endpoint_scheme')
        return None
    last_code = 'upstream_fetch_failed'
    for attempt in range(3):
        try:
            req = urllib.request.Request(
                api_url,
                headers={
                    'Accept': 'application/json',
                    'User-Agent': 'STShop-AutoSync/1.0',
                },
            )
            with urllib.request.urlopen(req, timeout=FETCH_TIMEOUT) as resp:
                if resp.status != 200:
                    last_code = f'upstream_http_{resp.status}'
                else:
                    raw = resp.read().decode('utf-8')
                    return json.loads(raw)
        except Exception:
            last_code = 'upstream_fetch_failed'
        if attempt < 2:
            time.sleep(1.5 * (attempt + 1))
    print(f'sync_skipped: {last_code}')
    return None


def plural(n, forms):
    n10 = n % 10
    n100 = n % 100
    if n10 == 1 and n100 != 11:
        return forms[0]
    if 2 <= n10 <= 4 and (n100 < 12 or n100 > 14):
        return forms[1]
    return forms[2]


def update_index_html_counts(old_in_stock, new_in_stock, total):
    if old_in_stock == new_in_stock:
        return False
    with open(INDEX_HTML_PATH, encoding='utf-8') as f:
        html = f.read()
    updated = html
    model_word_new = plural(new_in_stock, ['модель', 'модели', 'моделей'])
    updated = re.sub(
        r'В наличии \d+ модел(?:ь|и|ей)',
        f'В наличии {new_in_stock} {model_word_new}',
        updated,
    )
    updated = re.sub(
        r'(<div><dt>)\d+(</dt><dd>в наличии</dd></div>)',
        rf'\g<1>{new_in_stock}\g<2>',
        updated,
    )
    updated = re.sub(
        r'(data-count=")\d+(">)\d+(</span><span class="stat__label">вещей в наличии</span>)',
        rf'\g<1>{new_in_stock}\g<2>{new_in_stock}\g<3>',
        updated,
    )
    updated = re.sub(
        rf'({total} модел(?:ь|и|ей), )\d+( в наличии\.)',
        rf'\g<1>{new_in_stock}\g<2>',
        updated,
    )
    updated = re.sub(
        rf'(<strong>)\d+( из {total} в наличии</strong>)',
        rf'\g<1>{new_in_stock}\g<2>',
        updated,
    )
    updated = re.sub(
        rf'(В наличии )\d+( модел(?:ь|и|ей) из {total}\.)',
        rf'\g<1>{new_in_stock}\g<2>',
        updated,
    )
    if updated == html:
        return False
    with open(INDEX_HTML_PATH, 'w', encoding='utf-8', newline='\n') as f:
        f.write(updated)
    return True


def main():
    api_url = os.environ.get('SUPPLIER_API_URL', '').strip()
    if not api_url:
        print('sync_skipped: endpoint_not_configured')
        return 0

    try:
        markup = int(os.environ.get('PRICE_MARKUP', '400').strip() or '400')
    except ValueError:
        markup = 400
    markup = max(0, min(50000, markup))

    try:
        art_to_uid = load_item_map()
    except Exception:
        print('sync_skipped: map_parse_error')
        return 0
    if not art_to_uid:
        print('sync_skipped: map_not_configured')
        return 0

    payload = fetch_upstream(api_url)
    if payload is None:
        return 0

    raw_items = payload if isinstance(payload, list) else (payload.get('items') if isinstance(payload, dict) else None)
    if not isinstance(raw_items, list) or not raw_items:
        print('sync_skipped: invalid_payload')
        return 0

    by_uid = {}
    for item in raw_items:
        if isinstance(item, dict) and isinstance(item.get('id'), str) and item['id'].strip():
            by_uid[item['id'].strip()] = item

    # Читаем текущий data.js
    with open(DATA_JS_PATH, encoding='utf-8') as f:
        djs = f.read()
    m_meta = re.search(r'meta:\s*(\{.*?\}),\s*\n\s*cats:', djs, re.S)
    m_cats = re.search(r'cats:\s*(\[.*?\]),\s*\n\s*products:', djs, re.S)
    m_prods = re.search(r'products:\s*(\[.*?\])\s*\n\};', djs, re.S)
    if not (m_meta and m_cats and m_prods):
        print('sync_skipped: local_data_parse_error')
        return 0

    meta = json.loads(m_meta.group(1))
    cats_block = m_cats.group(1)
    products = json.loads(m_prods.group(1))
    by_art = {p['art']: p for p in products}

    staged = []
    valid_in_stock = 0
    for art, uid in art_to_uid.items():
        p = by_art.get(art)
        src = by_uid.get(uid)
        if not p or not src:
            continue
        try:
            raw_drop = float(src.get('drop_price'))
        except (TypeError, ValueError):
            continue
        if raw_drop <= 0:
            continue
        price = round(raw_drop) + markup
        if price < MIN_PRICE or price > MAX_PRICE:
            continue
        stock = src.get('is_in_stock') is True
        sizes = sanitize_sizes(src.get('sizes')) if stock else []
        if stock:
            valid_in_stock += 1
        staged.append((p, stock, sizes, price))

    # Circuit breaker: защита от пустого или битого ответа
    expected = len(art_to_uid)
    min_valid = max(10, int(expected * 0.65))
    if len(staged) < min_valid or (valid_in_stock == 0 and expected >= 20):
        print(f'sync_skipped: circuit_breaker (matched={len(staged)}/{expected}, in_stock={valid_in_stock})')
        return 0

    old_in_stock = sum(1 for p in products if p.get('stock'))
    changed = 0
    for p, stock, sizes, price in staged:
        if p['stock'] != stock or p['price'] != price or p['sizes'] != sizes:
            p['stock'] = stock
            p['sizes'] = sizes
            p['price'] = price
            if p['cat'] != 'shoes':
                p['fit'] = calc_fit(p['cat'], stock, sizes)
            rebuild_ad_desc(p)
            changed += 1

    if changed == 0:
        print(f'sync_ok: no_changes (checked={len(staged)}, in_stock={old_in_stock})')
        return 0

    new_in_stock = sum(1 for p in products if p.get('stock'))
    prices = [p['price'] for p in products]
    meta['total'] = len(products)
    meta['inStock'] = new_in_stock
    meta['photos'] = sum(int(p.get('n', 0)) for p in products)
    meta['brands'] = len({p['brand'] for p in products})
    meta['priceFrom'] = min(prices)
    meta['priceTo'] = max(prices)

    out_lines = [
        '/* STREET.SHOP (ST.SHOP) — публичные данные каталога.',
        '   Итоговые цены (дроп-цена + 400 ₽), локальные фото, реальные размеры в наличии и готовые описания для объявлений.',
        '   Служебное поле fit — битовая маска посадки одежды (0..6), рассчитанная только по доступным размерам. */',
        'window.ST_SHOP_DATA = {',
        f'  meta: {json.dumps(meta, ensure_ascii=False)},',
        f'  cats: {cats_block},',
        '  products: [',
    ]
    for i, p in enumerate(products):
        comma = ',' if i < len(products) - 1 else ''
        out_lines.append('    ' + json.dumps(p, ensure_ascii=False) + comma)
    out_lines.append('  ]')
    out_lines.append('};')
    out_lines.append('')

    with open(DATA_JS_PATH, 'w', encoding='utf-8', newline='\n') as f:
        f.write('\n'.join(out_lines))

    html_updated = update_index_html_counts(old_in_stock, new_in_stock, len(products))
    print(f'sync_ok: updated={changed}, in_stock={old_in_stock}->{new_in_stock}, html_updated={html_updated}')
    return 0


if __name__ == '__main__':
    sys.exit(main())
