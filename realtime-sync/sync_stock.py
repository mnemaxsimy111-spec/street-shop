#!/usr/bin/env python3
"""
STREET.SHOP — безопасная автосинхронизация каталога.
1. Обновляет размеры, цены (+PRICE_MARKUP), fit и adDesc у всех моделей в наличии.
2. Автоматически УДАЛЯЕТ модели, у которых закончилось наличие (или нет доступных размеров)
   либо которые пропали из полного каталога поставщика — с защитным circuit breaker,
   чисткой sync_state.json (при новом поступлении модель снова добавится) и сохранением
   фотографий, на которые ссылается витрина index.html.
3. Автоматически добавляет новые модели в наличии: скачивает и сжимает фото в WebP,
   генерирует чистое описание и описание для объявлений (adDesc), обновляет счётчики в index.html.
4. Хранит соответствия в sync_state.json ТОЛЬКО в виде солёного SHA-256 хэша (MAP_SALT),
   без утечек URL, доменов, внутренних UUID или закупочных цен поставщика.
"""
import hashlib
import io
import json
import os
import re
import shutil
import sys
import time
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor, as_completed

try:
    from PIL import Image
    HAS_PIL = True
except ImportError:
    HAS_PIL = False

REPO_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..'))
DATA_JS_PATH = os.path.join(REPO_ROOT, 'assets', 'data.js')
INDEX_HTML_PATH = os.path.join(REPO_ROOT, 'index.html')
PRODUCTS_DIR = os.path.join(REPO_ROOT, 'assets', 'products')
SYNC_STATE_PATH = os.path.join(os.path.dirname(__file__), 'sync_state.json')

SIZE_BITS = {'XS': 0, 'S': 1, 'M': 2, 'L': 3, 'XL': 4, 'XXL': 5, 'XXXL': 6}
SAFE_SIZE_RE = re.compile(r'^[A-Za-z0-9А-Яа-яЁё().\s/-]+$')
SAFE_ART_RE = re.compile(r'^ST-\d{3,5}$')

MIN_PRICE = 500
MAX_PRICE = 150000
FETCH_TIMEOUT = 15
PHOTO_TIMEOUT = 25

MAX_NEW_PER_RUN = 10
MAX_PHOTOS_PER_ITEM = 24
MAX_PHOTO_WIDTH = 1080
WEBP_QUALITY = 78
MAX_REPO_PHOTOS_MB = 850

TR = {
    'а':'a','б':'b','в':'v','г':'g','д':'d','е':'e','ё':'e','ж':'zh','з':'z','и':'i','й':'y',
    'к':'k','л':'l','м':'m','н':'n','о':'o','п':'p','р':'r','с':'s','т':'t','у':'u','ф':'f',
    'х':'h','ц':'ts','ч':'ch','ш':'sh','щ':'sch','ъ':'','ы':'y','ь':'','э':'e','ю':'yu','я':'ya',
    '×':'x'
}

SPAM_PATTERNS = [
    r'авито', r'доставк', r'пвз', r'возврат', r'пиши', r'не стесняй', r'на руках',
    r'бесплатн', r'эксклюзив', r'http', r't\.me', r'@\w', r'опт', r'стамбул', r'турци',
    r'lux', r'люкс', r'обмен', r'пример', r'брак', r'видео', r'размер[ы]?\s*:',
    r'производств', r'выбор', r'заказывай', r'скидк', r'акци', r'\.ru\b', r'\.com\b', r'\.co\b',
    r'дроп\s+цен',
]
SPAM_RE = re.compile('|'.join(SPAM_PATTERNS), re.I)

BRAND_ALIASES = {
    'a|x': 'Armani Exchange',
    'armani exchange': 'Armani Exchange',
    'ea7': 'Armani Exchange',
    'd&g': 'Dolce & Gabbana',
    'dolce & gabbana': 'Dolce & Gabbana',
    'dolce gabbana': 'Dolce & Gabbana',
    'ysl': 'Saint Laurent',
    'yves saint laurent': 'Saint Laurent',
    'saint laurent': 'Saint Laurent',
    'lv': 'Louis Vuitton',
    'louis vuitton': 'Louis Vuitton',
    'c.p. company': 'C.P. Company',
    'cp company': 'C.P. Company',
    'the north face': 'The North Face',
    'tnf': 'The North Face',
    'polo ralph lauren': 'Polo Ralph Lauren',
    'ralph lauren': 'Polo Ralph Lauren',
    'polo usa': 'Polo Ralph Lauren',
    'polo marlboro': 'Polo Marlboro',
    'maison margiela': 'Maison Margiela',
    'margiela': 'Maison Margiela',
    'rick owens': 'Rick Owens',
    'chrome hearts': 'Chrome Hearts',
    'stone island': 'Stone Island',
    'canada goose': 'Canada Goose',
    'hugo boss': 'Hugo Boss',
    'alpha industries': 'Alpha Industries',
    'jaded london': 'Jaded London',
    'marcelo burlon': 'Marcelo Burlon',
    'acme de la vie': 'Acme de la Vie',
    'vivienne westwood': 'Vivienne Westwood',
    'jean paul gaultier': 'Jean Paul Gaultier',
    'philipp plein': 'Philipp Plein',
    'not from paris madame': 'Not From Paris Madame',
    'droland miller': 'Droland Miller',
    'protocol index': 'Protocol Index',
    'bold brother': 'Bold Brothers',
    'bold brothers': 'Bold Brothers',
    "arc'teryx": "Arc'teryx",
    'arcteryx': "Arc'teryx",
    'stussy': 'Stussy',
    'hellstar': 'Hellstar',
    'sp5der': 'Sp5der',
    'denim tears': 'Denim Tears',
    'acne studios': 'Acne Studios',
    'miu miu': 'Miu Miu',
    'loewe': 'Loewe',
    'fendi': 'Fendi',
    'dior': 'Dior',
    'off-white': 'Off-White',
    'off white': 'Off-White',
    'corteiz': 'Corteiz',
    'essential': 'Essentials',
    'essentials': 'Essentials',
    'new balance': 'New Balance',
    'asics': 'ASICS',
    'salomon': 'Salomon',
    'puma': 'Puma',
    'carhartt': 'Carhartt',
    'palm angels': 'Palm Angels',
    'amiri': 'Amiri',
    'moncler': 'Moncler',
    'burberry': 'Burberry',
    'prada': 'Prada',
    'gucci': 'Gucci',
    'balenciaga': 'Balenciaga',
    'vetements': 'Vetements',
    'valentino': 'Valentino',
    'versace': 'Versace',
    'dsquared2': 'Dsquared2',
    'dsquared': 'Dsquared2',
    'napapijri': 'Napapijri',
    'parajumpers': 'Parajumpers',
    'casablanca': 'Casablanca',
    'chanel': 'Chanel',
    'guess': 'Guess',
    'oakley': 'Oakley',
    'playboy': 'Playboy',
    'supreme': 'Supreme',
    'thrasher': 'Thrasher',
    'traffic': 'Traffic',
    'nike': 'Nike',
    'adidas': 'Adidas',
    'lacoste': 'Lacoste',
    'lanvin': 'Lanvin',
    'bape': 'BAPE',
    'zara': 'Zara',
    'alyx': 'Alyx',
    'numeris': 'Numeris',
}

CAT_CLOSER = {
    'shoes': 'Отправлю дополнительные живые фото и помогу подобрать размер по длине стопы (EU).',
    'jackets': 'Помогу подобрать размер по росту и весу, при необходимости пришлю дополнительные фото и замеры.',
    'bombers': 'Помогу подобрать размер по росту и весу, отправлю живые фото и замеры по запросу.',
    'hoodies': 'Подберём размер по вашему росту и весу. Замеры и дополнительные фото отправлю в сообщения.',
    'tees': 'Помогу точно выбрать размер по росту и весу. Дополнительные фото и замеры скину по запросу.',
    'sweats': 'Помогу подобрать размер по росту и весу, отправлю замеры и дополнительные фото.',
    'suits': 'Помогу подобрать комплект по росту и весу. Дополнительные живые фото и замеры — в личке.',
    'vests': 'Помогу подобрать размер по росту и весу. Скину дополнительные фото и замеры по запросу.',
    'windbreakers': 'Помогу подобрать размер по росту и весу, отправлю дополнительные фото и замеры.',
    'pants': 'Помогу подобрать размер по росту и весу. Замеры по поясу и длине пришлю в сообщения.',
}

CAT_DEFAULT_DESC = {
    'shoes': 'Актуальный силуэт для повседневных образов. Все детали и лого выполнены аккуратно, удобная посадка на каждый день.',
    'jackets': 'Тёплая и практичная верхняя одежда для прохладного сезона. Плотный верх, аккуратный пошив и удобная посадка.',
    'bombers': 'Стильный бомбер с выразительным силуэтом. Отлично работает поверх худи, свитшота или базовой футболки.',
    'hoodies': 'Комфортное худи в актуальной уличной посадке. Плотная ткань и аккуратный пошив — универсальный вариант на каждый день.',
    'tees': 'Футболка прямого кроя на каждый день. Легко сочетается с карго, джоггерами и джинсами.',
    'sweats': 'Удобная модель с аккуратным пошивом и универсальной посадкой — практичная база для городского гардероба.',
    'suits': 'Цельный комплект верха и низа с аккуратной посадкой. Готовый образ без лишних усилий.',
    'vests': 'Практичная стёганая жилетка — удобно носить поверх худи, свитшота или толстовки в межсезонье.',
    'windbreakers': 'Лёгкий и практичный верхний слой для ветреной и переменчивой погоды.',
    'pants': 'Удобные штаны в актуальной посадке — универсальная вещь для повседневных образов.',
}

GARMENT_PREFIX_RE = re.compile(
    r'^(?:зип[\s-]*худи|кожаная\s+куртка|куртка\s+бомбер|куртка|пуховик|бомбер|ветровка|анорак|жилетка|жилет|'
    r'худи|толстовка|олимпийка|кофта|свитшот|свитер|лонгслив|футболка|поло|костюм|штаны|брюки|джинсы|'
    r'джоггеры|шорты|кроссовки|кеды|ботинки|тапочки|шлёпанцы|шлепанцы|сланцы|обувь)\s+',
    re.I
)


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


def fmt_space(n):
    return f'{int(n):,}'.replace(',', ' ')


def plural(n, forms):
    n10 = n % 10
    n100 = n % 100
    if n10 == 1 and n100 != 11:
        return forms[0]
    if 2 <= n10 <= 4 and (n100 < 12 or n100 > 14):
        return forms[1]
    return forms[2]


def slugify(s):
    out = []
    for ch in str(s).lower():
        if ch in TR:
            out.append(TR[ch])
        elif ('a' <= ch <= 'z') or ('0' <= ch <= '9'):
            out.append(ch)
        else:
            out.append('-')
    return re.sub(r'-+', '-', ''.join(out)).strip('-')[:48].strip('-') or 'item'


def hash_uid(salt, uid):
    return hashlib.sha256(f'{salt}:{uid}'.encode('utf-8')).hexdigest()[:24]


def dir_size_mb(path):
    total = 0
    if not os.path.isdir(path):
        return 0.0
    for root, _, files in os.walk(path):
        for fn in files:
            try:
                total += os.path.getsize(os.path.join(root, fn))
            except OSError:
                pass
    return total / (1024 * 1024)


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


def clean_name(raw_name):
    s = re.sub(r'\s+', ' ', str(raw_name or '')).strip()
    s = re.sub(r'\s+[xXхХ]\s+', ' × ', s)
    s = s.strip(' -–—/.,|')
    if s:
        s = s[0].upper() + s[1:]
    return s or 'Новая модель'


def detect_cat(name, category):
    text = f'{name} {category}'.lower().replace('ё', 'е')
    if re.search(r'кроссов|кед|ботин|тапоч|шлеп|сланц|обув|сапог|угги|лофер', text):
        return 'shoes'
    if 'бомбер' in text:
        return 'bombers'
    if re.search(r'ветров|анорак|дождевик|gorpcore', text):
        return 'windbreakers'
    if 'жилет' in text:
        return 'vests'
    if re.search(r'костюм|комплект', text):
        return 'suits'
    if re.search(r'штан|брюк|джинс|джогг|карго|шорт', text):
        return 'pants'
    if re.search(r'худи|зип|толстовк|олимпийк|кофта', text):
        return 'hoodies'
    if re.search(r'футболк|лонгслив|поло(?!\s+ralph)|майк', text):
        return 'tees'
    if re.search(r'свитшот|свитер', text):
        return 'sweats'
    if re.search(r'пуховик|куртк|парк|дубленк|пальто|верхняя одежд', text):
        return 'jackets'
    cat_low = str(category or '').lower()
    if 'худи' in cat_low:
        return 'hoodies'
    if 'футболк' in cat_low:
        return 'tees'
    if 'обув' in cat_low:
        return 'shoes'
    if 'костюм' in cat_low:
        return 'suits'
    if 'свит' in cat_low:
        return 'sweats'
    return 'jackets'


def detect_brand(name, existing_brands):
    low = name.lower().replace('ё', 'е')
    # Сначала проверяем известные бренды и алиасы (длинные первыми)
    combined = dict(BRAND_ALIASES)
    for b in existing_brands:
        combined[b.lower().replace('ё', 'е')] = b
    for key in sorted(combined.keys(), key=len, reverse=True):
        pat = r'(?<![a-zа-я0-9])' + re.escape(key) + r'(?![a-zа-я0-9])'
        if re.search(pat, low):
            return combined[key]
    # Запасной вариант: первые латинские слова после типа вещи
    rest = GARMENT_PREFIX_RE.sub('', name).strip()
    m = re.match(r'^([A-Za-z][A-Za-z0-9&.\'-]*(?:\s+[A-Za-z][A-Za-z0-9&.\'-]*)?)', rest)
    if m:
        return m.group(1).strip()
    return 'Streetwear'


def clean_supplier_notes(raw_desc):
    if not raw_desc:
        return [], []
    # Удаляем эмодзи и декоративные маркеры
    txt = str(raw_desc)
    notes = []
    feats = []
    for raw_line in txt.splitlines():
        line = re.sub(r'[^\w\sА-Яа-яЁёA-Za-z0-9.,:;()/\-+|&\'"]+', ' ', raw_line)
        line = re.sub(r'\s+', ' ', line).strip(' -•·:;,')
        if len(line) < 4 or SPAM_RE.search(line):
            continue
        low = line.lower()
        if 'бирк' in low:
            if 'Внутренние и навесные бирки' not in feats:
                feats.append('Внутренние и навесные бирки')
            continue
        if 'nfc' in low and 'NFC-метка' not in feats:
            feats.append('NFC-метка')
        if 'без кармана' in low and 'Без кармана' not in feats:
            feats.append('Без кармана')
        elif 'с карманом' in low and 'Карман-кенгуру' not in feats:
            feats.append('Карман-кенгуру')
        if 'без шнурка' in low and 'Без шнурка' not in feats:
            feats.append('Без шнурка')
        elif 'со шнурком' in low and 'Капюшон со шнурком' not in feats:
            feats.append('Капюшон со шнурком')
        if 'хлопок' in low and 'Хлопок' not in feats:
            feats.append('Хлопок')
        if 'мех' in low and 'Меховая отделка' not in feats:
            feats.append('Меховая отделка')
        if 'глянц' in low and 'Глянцевая фактура' not in feats:
            feats.append('Глянцевая фактура')
        notes.append(line)
    return notes[:2], feats


def build_new_copy(name, cat, raw_desc):
    notes, feats = clean_supplier_notes(raw_desc)
    low_name = name.lower()
    if 'зип' in low_name and 'Застёжка-молния' not in feats:
        feats.insert(0, 'Застёжка-молния')
    if cat == 'hoodies' and 'Капюшон' not in feats:
        feats.append('Капюшон')
    if cat == 'tees' and 'Прямой крой' not in feats:
        feats.insert(0, 'Прямой крой')
    if cat == 'jackets' and 'Утеплённая модель' not in feats:
        feats.append('Утеплённая модель')
    if cat == 'windbreakers' and 'Лёгкий верхний слой' not in feats:
        feats.append('Лёгкий верхний слой')
    if 'Внутренние и навесные бирки' not in feats and cat != 'shoes':
        feats.append('Внутренние и навесные бирки')
    feats = feats[:4]

    if notes:
        note_text = '. '.join(n.rstrip('.') for n in notes) + '.'
        desc = f'{name}. {note_text} {CAT_DEFAULT_DESC.get(cat, "")}'.strip()
    else:
        desc = f'{name}. {CAT_DEFAULT_DESC.get(cat, "")}'.strip()
    return desc, feats


def make_ad_desc(p):
    lines = [f'{p["name"]} — {fmt_rub(p["price"])}', '']
    desc_clean = p['desc'].strip()
    if p['stock']:
        lines.append(desc_clean)
    else:
        desc_clean = re.sub(r'\s*Сейчас модель отсутствует в наличии[^.]*\.?', '', desc_clean).strip()
        if desc_clean:
            lines.append(desc_clean)
        lines.append('Статус: временно нет в наличии — уточняйте поступление в сообщениях.')
    lines.append('')
    feats = p.get('feats') or []
    if feats:
        lines.append('Особенности:')
        for f in feats:
            if 'Telegram' in f or 'Фото пришлём' in f:
                lines.append('• Живые фото пришлю по запросу')
            else:
                lines.append(f'• {f}')
        lines.append('')
    if p['stock'] and p.get('sizes'):
        label = 'Размеры в наличии (EU): ' if p['cat'] == 'shoes' else 'Размеры в наличии: '
        lines.append(label + ', '.join(p['sizes']))
    else:
        lines.append('Размеры: уточняйте в сообщениях')
    lines.append(f'Цена: {fmt_rub(p["price"])}')
    lines.append(f'Артикул: {p["art"]}')
    lines.append('')
    lines.append(CAT_CLOSER.get(p['cat'], 'Помогу с выбором размера и пришлю дополнительные фото по запросу.'))
    lines.append('Доставка по РФ / самовывоз — пишите, всё расскажу и быстро оформлю заказ.')
    return '\n'.join(lines)


def rebuild_ad_desc(p):
    ad = p.get('adDesc')
    if not ad:
        p['adDesc'] = make_ad_desc(p)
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


def download_single_photo(url, proxy_base):
    if not isinstance(url, str) or not url.startswith('https://'):
        return None
    candidates = []
    if proxy_base and proxy_base.startswith('https://'):
        enc = urllib.parse.quote(url, safe='')
        candidates.append(f'{proxy_base}?url={enc}&w={MAX_PHOTO_WIDTH}&q=82')
    candidates.append(url)

    for target in candidates:
        for attempt in range(2):
            try:
                req = urllib.request.Request(
                    target,
                    headers={
                        'User-Agent': 'STShop-AutoSync/1.0',
                        'Accept': 'image/webp,image/*,*/*',
                    },
                )
                with urllib.request.urlopen(req, timeout=PHOTO_TIMEOUT) as resp:
                    if resp.status != 200:
                        continue
                    raw = resp.read()
                if len(raw) < 500 or len(raw) > 20 * 1024 * 1024:
                    continue
                with Image.open(io.BytesIO(raw)) as im:
                    im = im.convert('RGB')
                    if im.width > MAX_PHOTO_WIDTH:
                        nh = int(im.height * MAX_PHOTO_WIDTH / im.width)
                        im = im.resize((MAX_PHOTO_WIDTH, nh), Image.Resampling.LANCZOS)
                    buf = io.BytesIO()
                    im.save(buf, 'WEBP', quality=WEBP_QUALITY, method=4)
                    data = buf.getvalue()
                if len(data) > 500:
                    return data
            except Exception:
                time.sleep(0.5 * (attempt + 1))
    return None


def download_item_photos(photo_urls, abs_dir, proxy_base):
    urls = [u for u in (photo_urls or []) if isinstance(u, str) and u.startswith('https://')][:MAX_PHOTOS_PER_ITEM]
    if not urls:
        return 0, True  # нет исходных фото — допустимо
    if not HAS_PIL:
        return 0, False

    results = {}
    with ThreadPoolExecutor(max_workers=6) as ex:
        futs = {ex.submit(download_single_photo, u, proxy_base): i for i, u in enumerate(urls)}
        for fut in as_completed(futs):
            idx = futs[fut]
            blob = fut.result()
            if blob:
                results[idx] = blob

    if not results:
        return 0, False

    os.makedirs(abs_dir, exist_ok=True)
    saved = 0
    for idx in sorted(results.keys()):
        saved += 1
        with open(os.path.join(abs_dir, f'{saved:02d}.webp'), 'wb') as f:
            f.write(results[idx])
    return saved, True


def load_legacy_item_map():
    merged = {}
    chunks = [os.environ.get('ITEM_MAP_JSON', '')]
    for i in range(1, 11):
        chunks.append(os.environ.get(f'ITEM_MAP_PART_{i}', ''))
    for raw in chunks:
        raw = raw.strip()
        if not raw:
            continue
        parsed = json.loads(raw)
        if isinstance(parsed, dict):
            for art, uid in parsed.items():
                if SAFE_ART_RE.match(str(art)) and isinstance(uid, str) and uid.strip():
                    merged[str(art)] = uid.strip()
    return merged


def protected_dirs_from_html():
    protected = set()
    if not os.path.exists(INDEX_HTML_PATH):
        return protected
    try:
        with open(INDEX_HTML_PATH, encoding='utf-8') as f:
            html = f.read()
        for m in re.finditer(r'assets/products/([A-Za-z0-9._-]+)/', html):
            protected.add(m.group(1))
    except Exception:
        pass
    return protected


def safe_remove_product_dir(rel_dir, protected_dirs):
    if not isinstance(rel_dir, str) or not rel_dir.startswith('assets/products/'):
        return False
    dname = rel_dir.split('/', 2)[2].strip('/')
    if not dname or '/' in dname or '\\' in dname or '..' in dname:
        return False
    if dname in protected_dirs:
        return False
    abs_root = os.path.abspath(PRODUCTS_DIR)
    abs_dir = os.path.abspath(os.path.join(PRODUCTS_DIR, dname))
    if os.path.dirname(abs_dir) != abs_root:
        return False
    if os.path.isdir(abs_dir):
        shutil.rmtree(abs_dir, ignore_errors=True)
        return True
    return False


def load_sync_state(salt):
    if os.path.exists(SYNC_STATE_PATH):
        try:
            with open(SYNC_STATE_PATH, encoding='utf-8') as f:
                obj = json.load(f)
            if isinstance(obj, dict) and isinstance(obj.get('items'), dict):
                next_id = obj.get('next_id', 0)
                try:
                    next_id = max(0, int(next_id))
                except (TypeError, ValueError):
                    next_id = 0
                return dict(obj['items']), next_id, True
        except Exception:
            pass
    # Fallback: построить из ITEM_MAP_PART_* + salt
    if salt:
        legacy = load_legacy_item_map()
        if legacy:
            return {hash_uid(salt, uid): art for art, uid in legacy.items()}, 0, True
    return {}, 0, False


def save_sync_state(hash_to_art, next_id):
    with open(SYNC_STATE_PATH, 'w', encoding='utf-8', newline='\n') as f:
        json.dump(
            {'version': 1, 'next_id': int(next_id), 'items': hash_to_art},
            f,
            ensure_ascii=False,
            indent=2,
        )
        f.write('\n')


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
                    return json.loads(resp.read().decode('utf-8'))
        except Exception:
            last_code = 'upstream_fetch_failed'
        if attempt < 2:
            time.sleep(1.5 * (attempt + 1))
    print(f'sync_skipped: {last_code}')
    return None


def calc_opt_price(src, opt_markup):
    raw_ws = src.get('wholesale_price')
    if raw_ws is None:
        return None
    try:
        ws = float(raw_ws)
    except (TypeError, ValueError):
        return None
    if ws <= 0:
        return None
    opt_p = round(ws) + opt_markup
    if opt_p < MIN_PRICE or opt_p > MAX_PRICE:
        return None
    return opt_p


def update_index_html_all_counts(meta):
    total = int(meta['total'])
    in_stock = int(meta['inStock'])
    opt_total = int(meta.get('optTotal', 0))
    photos = int(meta['photos'])
    brands = int(meta['brands'])
    photos_fmt = fmt_space(photos)
    photo_phrase = f'{photos_fmt} {plural(photos, ["живое фото", "живых фото", "живых фото"])}'
    model_total_word = plural(total, ['модель', 'модели', 'моделей'])
    model_stock_word = plural(in_stock, ['модель', 'модели', 'моделей'])
    opt_word = plural(opt_total, ['модель', 'модели', 'моделей'])
    brand_word = plural(brands, ['бренд', 'бренда', 'брендов'])

    with open(INDEX_HTML_PATH, encoding='utf-8') as f:
        html = f.read()
    updated = html

    updated = re.sub(
        r'(<meta property="og:description" content=")\d+ модел(?:ь|и|ей), [\d ]+ жив(?:ое|ых) фото\.',
        rf'\g<1>{total} {model_total_word}, {photo_phrase}.',
        updated,
    )
    updated = re.sub(
        r'В наличии \d+ модел(?:ь|и|ей)',
        f'В наличии {in_stock} {model_stock_word}',
        updated,
    )
    updated = re.sub(
        r'<span>[\d ]+ жив(?:ое|ых) фото</span>',
        f'<span>{photo_phrase}</span>',
        updated,
    )
    updated = re.sub(
        r'<span>\d+ бренд(?:а|ов)?</span>',
        f'<span>{brands} {brand_word}</span>',
        updated,
    )
    updated = re.sub(
        r'(<a href="#catalog">Каталог <span>)\d+(</span></a>)',
        rf'\g<1>{total}\g<2>',
        updated,
    )
    updated = re.sub(
        r'(<div><dt>)\d+(</dt><dd>моделей</dd></div>)',
        rf'\g<1>{total}\g<2>',
        updated,
    )
    updated = re.sub(
        r'(<div><dt>)[\d ]+(</dt><dd>жив(?:ое|ых) фото</dd></div>)',
        rf'\g<1>{photos_fmt}</dt><dd>{plural(photos, ["живое фото", "живых фото", "живых фото"])}</dd></div>',
        updated,
    )
    updated = re.sub(
        r'(<div><dt>)\d+(</dt><dd>в наличии</dd></div>)',
        rf'\g<1>{in_stock}\g<2>',
        updated,
    )
    updated = re.sub(
        r'(data-count=")\d+(">)\d+(</span><span class="stat__label">моделей в каталоге</span>)',
        rf'\g<1>{total}\g<2>{total}\g<3>',
        updated,
    )
    updated = re.sub(
        r'(data-count=")\d+(">)\d+(</span><span class="stat__label">вещей в наличии</span>)',
        rf'\g<1>{in_stock}\g<2>{in_stock}\g<3>',
        updated,
    )
    updated = re.sub(
        r'(data-count=")\d+(" data-format="space">)[\d ]+(</span><span class="stat__label">живых фотографий</span>)',
        rf'\g<1>{photos}\g<2>{photos_fmt}\g<3>',
        updated,
    )
    updated = re.sub(
        r'(data-count=")\d+(">)\d+(</span><span class="stat__label">брендов</span>)',
        rf'\g<1>{brands}\g<2>{brands}\g<3>',
        updated,
    )
    updated = re.sub(
        r'\d+ модел(?:ь|и|ей), \d+ в наличии\.',
        f'{total} {model_total_word}, {in_stock} в наличии.',
        updated,
    )
    updated = re.sub(
        r'(в каталоге )\d+ модел(?:ь|и|ей)\.',
        rf'\g<1>{total} {model_total_word}.',
        updated,
    )
    updated = re.sub(
        r'<strong>[\d ]+ жив(?:ое|ых) фото</strong>',
        f'<strong>{photo_phrase}</strong>',
        updated,
    )
    updated = re.sub(
        r'<strong>\d+ из \d+ в наличии</strong>',
        f'<strong>{in_stock} из {total} в наличии</strong>',
        updated,
    )
    updated = re.sub(
        r'<strong>\d+ бренд(?:а|ов)?</strong>',
        f'<strong>{brands} {brand_word}</strong>',
        updated,
    )
    updated = re.sub(
        r'В наличии \d+ модел(?:ь|и|ей) из \d+\.',
        f'В наличии {in_stock} {model_stock_word} из {total}.',
        updated,
    )
    updated = re.sub(
        r'(<span data-mode-count="drop">)\d+(</span>\s*модел(?:ь|и|ей))',
        rf'\g<1>{in_stock}</span> {model_stock_word}',
        updated,
    )
    updated = re.sub(
        r'(<span data-mode-count="opt">)\d+(</span>\s*модел(?:ь|и|ей))',
        rf'\g<1>{opt_total}</span> {opt_word}',
        updated,
    )

    if updated == html:
        return False
    with open(INDEX_HTML_PATH, 'w', encoding='utf-8', newline='\n') as f:
        f.write(updated)
    return True


def main():
    dry_run = '--dry-run' in sys.argv
    api_url = os.environ.get('SUPPLIER_API_URL', '').strip()
    proxy_base = os.environ.get('SUPPLIER_IMG_PROXY', '').strip().rstrip('/')
    salt = os.environ.get('MAP_SALT', '').strip()

    if not api_url:
        print('sync_skipped: endpoint_not_configured')
        return 0

    try:
        markup = max(0, min(50000, int(os.environ.get('PRICE_MARKUP', '400').strip() or '400')))
    except ValueError:
        markup = 400
    try:
        opt_markup = max(0, min(50000, int(os.environ.get('OPT_PRICE_MARKUP', '250').strip() or '250')))
    except ValueError:
        opt_markup = 250

    # Загружаем солёную карту хэшей (предпочтительно) или legacy ITEM_MAP_PART_*
    try:
        hash_to_art, state_next_id, state_ok = load_sync_state(salt)
        legacy_map = {} if (salt and hash_to_art) else load_legacy_item_map()
    except Exception:
        print('sync_skipped: map_parse_error')
        return 0

    if not hash_to_art and not legacy_map:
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
    existing_brands = sorted({p['brand'] for p in products})
    next_id = max(state_next_id, max((p['id'] for p in products), default=0) + 1)

    # Сопоставление существующих товаров
    staged_updates = []
    matched_arts = set()
    valid_in_stock = 0
    new_candidates = []
    to_remove_arts = set()
    art_to_hash = {}

    if salt and hash_to_art:
        art_to_hash = {art: h for h, art in hash_to_art.items()}
        expected = len(hash_to_art)
        for uid, src in by_uid.items():
            h = hash_uid(salt, uid)
            art = hash_to_art.get(h)
            if art:
                p = by_art.get(art)
                if not p:
                    continue
                matched_arts.add(art)
                try:
                    raw_drop = float(src.get('drop_price'))
                except (TypeError, ValueError):
                    continue
                if raw_drop <= 0:
                    continue
                price = round(raw_drop) + markup
                if price < MIN_PRICE or price > MAX_PRICE:
                    continue
                raw_in_stock = src.get('is_in_stock') is True
                sizes = sanitize_sizes(src.get('sizes')) if raw_in_stock else []
                stock = raw_in_stock and bool(sizes)
                opt_price = calc_opt_price(src, opt_markup) if stock else None
                if stock:
                    valid_in_stock += 1
                    staged_updates.append((p, stock, sizes, price, opt_price, src))
                else:
                    staged_updates.append((p, False, [], price, None, src))
                    to_remove_arts.add(art)
            else:
                if src.get('is_in_stock') is True and sanitize_sizes(src.get('sizes')):
                    new_candidates.append((h, src))
    else:
        expected = len(legacy_map)
        for art, uid in legacy_map.items():
            p = by_art.get(art)
            src = by_uid.get(uid)
            if not p or not src:
                continue
            matched_arts.add(art)
            try:
                raw_drop = float(src.get('drop_price'))
            except (TypeError, ValueError):
                continue
            if raw_drop <= 0:
                continue
            price = round(raw_drop) + markup
            if price < MIN_PRICE or price > MAX_PRICE:
                continue
            raw_in_stock = src.get('is_in_stock') is True
            sizes = sanitize_sizes(src.get('sizes')) if raw_in_stock else []
            stock = raw_in_stock and bool(sizes)
            opt_price = calc_opt_price(src, opt_markup) if stock else None
            if stock:
                valid_in_stock += 1
                staged_updates.append((p, stock, sizes, price, opt_price, src))
            else:
                staged_updates.append((p, False, [], price, None, src))
                to_remove_arts.add(art)

    # Circuit breaker: защита от пустого или битого ответа
    min_valid = max(10, int(expected * 0.65))
    min_in_stock = max(10, int(expected * 0.25)) if expected >= 20 else 0
    if len(staged_updates) < min_valid or valid_in_stock < min_in_stock:
        print(f'sync_skipped: circuit_breaker (matched={len(staged_updates)}/{expected}, in_stock={valid_in_stock})')
        return 0

    # Если привязанная модель полностью пропала из полного каталога поставщика — тоже удаляем
    if salt and hash_to_art and len(raw_items) >= max(80, int(expected * 0.7)):
        for art in set(hash_to_art.values()):
            if art not in matched_arts and art in by_art:
                to_remove_arts.add(art)

    # Также убираем уже зависшие позиции без наличия/размеров
    for p in products:
        if not p.get('stock') or not p.get('sizes'):
            to_remove_arts.add(p['art'])

    # Защита от массового удаления при сбое API поставщика
    max_remove = max(25, int(len(products) * 0.35))
    if len(to_remove_arts) > max_remove:
        print(f'sync_skipped: mass_remove_guard (remove={len(to_remove_arts)} > limit={max_remove})')
        return 0

    changed_existing = 0
    backfilled_items = 0
    current_mb_cache = None
    for p, stock, sizes, price, opt_price, src in staged_updates:
        if p['art'] in to_remove_arts:
            continue
        item_changed = False
        cur_opt = p.get('optPrice')
        if p['stock'] != stock or p['price'] != price or p['sizes'] != sizes or cur_opt != opt_price:
            p['stock'] = stock
            p['sizes'] = sizes
            p['price'] = price
            if opt_price is not None:
                p['optPrice'] = opt_price
            else:
                p.pop('optPrice', None)
            if p['cat'] != 'shoes':
                p['fit'] = calc_fit(p['cat'], stock, sizes)
            rebuild_ad_desc(p)
            item_changed = True

        # Автодокачка фото, если у существующего товара было 0 фото, а поставщик их загрузил
        sup_photos = [u for u in (src.get('photo_urls') or []) if isinstance(u, str) and u.startswith('https://')]
        if int(p.get('n', 0)) == 0 and sup_photos:
            if current_mb_cache is None:
                current_mb_cache = dir_size_mb(PRODUCTS_DIR)
            if current_mb_cache < MAX_REPO_PHOTOS_MB:
                rel_dir = p.get('dir', '')
                if isinstance(rel_dir, str) and rel_dir.startswith('assets/products/'):
                    dname = rel_dir.split('/', 2)[2].strip('/')
                    abs_dir = os.path.abspath(os.path.join(PRODUCTS_DIR, dname))
                    if dname and '/' not in dname and '\\' not in dname and '..' not in dname and os.path.dirname(abs_dir) == os.path.abspath(PRODUCTS_DIR):
                        if dry_run:
                            print(f'dry_run_backfill: {p["art"]} | photos={len(sup_photos)}')
                            backfilled_items += 1
                            item_changed = True
                        else:
                            saved_n, ok_photos = download_item_photos(sup_photos, abs_dir, proxy_base)
                            if ok_photos and saved_n > 0:
                                p['n'] = saved_n
                                backfilled_items += 1
                                item_changed = True
        if item_changed:
            changed_existing += 1

    # Удаляем товары без наличия/размеров из data.js, sync_state.json и чистим их фото
    removed_count = 0
    state_changed = False
    protected_dirs = protected_dirs_from_html()
    if to_remove_arts:
        kept_products = []
        for p in products:
            art = p['art']
            if art in to_remove_arts:
                if not dry_run:
                    safe_remove_product_dir(p.get('dir', ''), protected_dirs)
                    h = art_to_hash.get(art)
                    if h and h in hash_to_art:
                        del hash_to_art[h]
                        state_changed = True
                removed_count += 1
            else:
                kept_products.append(p)
        products = kept_products
        existing_brands = sorted({p['brand'] for p in products})

    # Автодобавление новых моделей и скачивание оптимизированных WebP-фото
    added_new = 0
    skipped_new = 0
    can_auto_add = bool(salt and hash_to_art and new_candidates)

    if can_auto_add:
        current_mb = dir_size_mb(PRODUCTS_DIR)
        used_dirs = set(os.listdir(PRODUCTS_DIR)) if os.path.isdir(PRODUCTS_DIR) else set()

        if current_mb >= MAX_REPO_PHOTOS_MB:
            print(f'new_items_paused: repo_photos_limit ({current_mb:.1f} MB >= {MAX_REPO_PHOTOS_MB} MB)')
        else:
            for h, src in new_candidates[:MAX_NEW_PER_RUN]:
                try:
                    raw_drop = float(src.get('drop_price'))
                except (TypeError, ValueError):
                    skipped_new += 1
                    continue
                if raw_drop <= 0:
                    skipped_new += 1
                    continue
                price = round(raw_drop) + markup
                if price < MIN_PRICE or price > MAX_PRICE:
                    skipped_new += 1
                    continue

                sizes = sanitize_sizes(src.get('sizes'))
                if not sizes:
                    skipped_new += 1
                    continue
                name = clean_name(src.get('name'))
                cat = detect_cat(name, src.get('category'))
                brand = detect_brand(name, existing_brands)
                desc, feats = build_new_copy(name, cat, src.get('description'))
                slug = slugify(name)
                dname = f'p{next_id:03d}-{slug}'
                if dname in used_dirs:
                    dname = f'p{next_id:03d}-{slug}-v2'
                abs_dir = os.path.join(PRODUCTS_DIR, dname)

                if dry_run:
                    print(f'dry_run_new: ST-{next_id:03d} | cat={cat} | brand={brand} | price={price} | photos={len(src.get("photo_urls") or [])} | name={name}')
                    added_new += 1
                    next_id += 1
                    continue

                saved_n, ok_photos = download_item_photos(src.get('photo_urls') or [], abs_dir, proxy_base)
                if not ok_photos:
                    if os.path.isdir(abs_dir):
                        shutil.rmtree(abs_dir, ignore_errors=True)
                    skipped_new += 1
                    continue

                item = {
                    'id': next_id,
                    'art': f'ST-{next_id:03d}',
                    'dir': f'assets/products/{dname}',
                    'n': saved_n,
                    'name': name,
                    'brand': brand,
                    'cat': cat,
                    'stock': True,
                    'price': price,
                    'sizes': sizes,
                }
                new_opt = calc_opt_price(src, opt_markup)
                if new_opt is not None:
                    item['optPrice'] = new_opt
                rec = src.get('recommended_price')
                if rec is not None:
                    try:
                        old_p = round(float(rec)) + markup
                        if old_p > price and old_p <= MAX_PRICE:
                            item['old'] = old_p
                    except (TypeError, ValueError):
                        pass
                item['desc'] = desc
                item['feats'] = feats
                if cat != 'shoes':
                    item['fit'] = calc_fit(cat, True, sizes)
                item['adDesc'] = make_ad_desc(item)

                products.append(item)
                hash_to_art[h] = item['art']
                used_dirs.add(dname)
                if brand not in existing_brands:
                    existing_brands.append(brand)
                added_new += 1
                state_changed = True
                next_id += 1

    if dry_run:
        print(f'dry_run_summary: updated={changed_existing}, backfilled={backfilled_items}, removed={removed_count}, new={added_new}, skipped_new={skipped_new}, next_id={next_id}')
        return 0

    if changed_existing == 0 and removed_count == 0 and added_new == 0:
        print(f'sync_ok: no_changes (checked={len(staged_updates)}, new_pending={max(0, len(new_candidates) - skipped_new)})')
        return 0

    new_in_stock = sum(1 for p in products if p.get('stock'))
    prices = [p['price'] for p in products]
    opt_prices = [p['optPrice'] for p in products if isinstance(p.get('optPrice'), int) and p['optPrice'] > 0]
    meta['total'] = len(products)
    meta['inStock'] = new_in_stock
    meta['optTotal'] = len(opt_prices)
    meta['optPriceFrom'] = min(opt_prices) if opt_prices else 0
    meta['optPriceTo'] = max(opt_prices) if opt_prices else 0
    meta['photos'] = sum(int(p.get('n', 0)) for p in products)
    meta['brands'] = len({p['brand'] for p in products})
    meta['priceFrom'] = min(prices) if prices else 0
    meta['priceTo'] = max(prices) if prices else 0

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

    html_updated = update_index_html_all_counts(meta)
    if state_changed:
        save_sync_state(hash_to_art, next_id)

    print(
        f'sync_ok: updated={changed_existing}, backfilled={backfilled_items}, removed={removed_count}, '
        f'added_new={added_new}, skipped_new={skipped_new}, '
        f'total={meta["total"]}, in_stock={new_in_stock}, photos={meta["photos"]}, html_updated={html_updated}'
    )
    return 0


if __name__ == '__main__':
    sys.exit(main())
