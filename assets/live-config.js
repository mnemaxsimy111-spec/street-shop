/* STREET.SHOP — настройки безопасного real-time обновления наличия.
   После деплоя Cloudflare Worker (см. realtime-sync/README.md) вставьте URL эндпоинта /live.
   Пока endpoint пустой, сайт работает от встроенного assets/data.js без лишних запросов. */
window.ST_SHOP_LIVE_CONFIG = {
  endpoint: '',
  pollMs: 60000
};
