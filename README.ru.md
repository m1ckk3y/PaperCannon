[English](README.md) | **Русский**

# PaperCannon

Терминал для paper-trading межбиржевого криптоарбитража на **Node.js, TypeScript, Express 5, React 19 и Vite 8**.

Приложение принимает публичные WebSocket- и REST-котировки и стаканы на **Kraken, Gate.io, SafeTrade, LBank, BigONE и Bybit**, рассчитывает чистый спред с учётом торговых комиссий, проскальзывания по стакану и штрафа за устаревшие котировки, а также ведёт сохраняемый paper-trading движок с раздельными балансами, сетевыми комиссиями вывода, опциональными on-chain задержками подтверждений, проверкой стакана с учётом задержки исполнения, аналитикой, оффлайн реплей-бэктестером и безопасными алертами.

![Терминал PaperCannon — симуляция бумажной торговли](docs/screenshot.png)

## Биржи

| Биржа | Формат пары | Публичные потоки рыночных данных |
|---|---|---|
| Kraken | `BTC/USDT` (поддержка legacy-ключей `XBT`/`XXBT`/`XDG`/`ZUSD`) | WebSocket v2 (`ticker`) + REST `/0/public/Ticker` (пакетный), `/0/public/Depth` |
| Gate.io | `BTC_USDT` | WebSocket v4 (`spot.tickers`) + REST `/api/v4/spot/tickers` (пакетный), `/api/v4/spot/order_book` |
| SafeTrade | `btcusdt` | REST `/api/v2/peatio/public/markets/{market}/tickers`, `/depth` |
| LBank | `btc_usdt` | REST `/v2/depth.do` |
| BigONE | `BTC-USDT` | REST `/api/v3/asset_pairs/tickers` (пакетный), `/depth` |
| Bybit | `BTCUSDT` | WebSocket v5 (`tickers.*`) + REST `/v5/market/tickers` (пакетный), `/v5/market/orderbook` |

API-ключи не требуются — все данные поступают из публичных эндпоинтов. Коннекторы отслеживают телеметрию состояния бирж (транспорт `WS`/`REST`, EMA задержки, кулдауны, блокировки), кэшируют отсутствующие пары на 30 минут (`MissingCache`) и автоматически уходят в экспоненциальную паузу при таймаутах, 429/5xx или региональных ограничениях.

## Структура проекта

```
server.ts                # Express 5 API-сервер, SSE /api/stream, экспорт, бэктест-маршруты, middleware защиты
server/
  alerts.ts              # SSRF-защищённый валидатор вебхуков (Discord/Slack/Telegram HTTPS allowlist) и AlertManager
  config.ts              # Дефолты из env, комиссии торгов и вывода, сети переводов и время подтверждений
  exchanges.ts           # Публичные REST-коннекторы и телеметрия состояния VenueBackoff
  mutex.ts               # AsyncMutex для сериализации конкурентных изменений состояния движка
  paper.ts               # PaperEngine: балансы, переводы в пути, ре-чек задержки, переоценка комиссий, аналитика
  replay.ts              # Встроенная волатильная сессия, живой MarketRecorder и детерминированный бэктестер
  scanner.ts             # MarketPipeline: WS + REST, пересчёт по стакану, алерты, запись фреймов
  spread.ts              # Расчёт спредов, комиссий, проскальзывания, затухания и устаревания котировок
  storage.ts             # Атомарное локальное JSON-хранилище (./data/state.json и ./data/recordings/*.json)
  symbols.ts             # Нормализация канонических пар и форматирование тикеров под биржи
  types.ts               # Общие TypeScript-интерфейсы бэкенда
  ws-feeds.ts            # Менеджер нативных WebSocket-клиентов и чистые парсеры для Kraken, Gate.io, Bybit
  engine.test.ts         # 28 юнит- и HTTP API интеграционных тестов (node:test)
frontend/
  index.html             # Точка входа HTML и метаданные
  vite.config.ts         # Конфигурация Vite 8 (host 0.0.0.0, port 3000, HMR отключён)
  src/
    App.tsx              # Корневой компонент, SSE EventSource с fallback на поллинг, вкладки и звуковые алерты
    App.css              # Стили терминала Variation 5, тёмная/светлая тема, графики и адаптив
    index.css            # CSS-переменные темы, типографика и базовые стили
    theme.ts             # Сохранение темы в localStorage (ключ arb.theme)
    types.ts             # Типы ответов API на фронтенде
    components/          # Common, Header, HeroStrip, TickersPanel, TradesPanel, OpportunitiesPanel, AnalyticsPanel, ReplayPanel, PaperSidebar, SettingsDrawer
    utils/               # format.ts (форматирование), sound.ts (звуковые сигналы Web Audio API)
```

## Быстрый старт

```bash
npm install
npm run dev
```

Откройте **http://localhost:3000** — единый Express-сервер раздаёт и API (`/api/*`), и React-фронтенд через Vite middleware на порту `3000`.

### Продакшн-сборка

```bash
npm run build
npm start
```

`npm run build` проверяет типы фронтенда и сервера (`tsc --noEmit`) и собирает клиентский бандл в `frontend/dist`. `npm start` запускает `NODE_ENV=production tsx server.ts` и раздаёт собранную статику вместе с API.

### Переменные окружения

Можно задать любые из необязательных переменных (см. `.env.example`):

| Переменная | По умолчанию | Назначение |
|---|---|---|
| `PORT` | `3000` | Порт HTTP-сервера (`0.0.0.0`) |
| `ARBITRAGE_DATA_DIR` | `./data` | Директория для атомарного сохранения состояния и записей реплея |
| `ARBITRAGE_NET_BPS_THRESHOLD` | `30` | Минимальный чистый спред (в bps) для фиксации и исполнения сделки |
| `ARBITRAGE_POLL_INTERVAL` | `2` | Интервал резервного REST-опроса бирж в секундах |
| `ARBITRAGE_PAPER_STARTING_QUOTE` | `1000` | Стартовый баланс `USDT` на каждой бирже |
| `ARBITRAGE_PAPER_BASE_SEED_QUOTE` | `1000` | Эквивалент в `USDT` для каждого базового актива при стартовом засеве |
| `ARBITRAGE_PAPER_NOTIONAL_PCT` | `0.37` | Размер сделки как доля от стартового капитала (`0.37` = 37%) |
| `ARBITRAGE_PAPER_REBALANCE_TARGET` | `3` | Целевой запас актива после ленивой ребалансировки (в кратных сделках) |
| `TRUST_PROXY` | *(не задано)* | Настройка Express `trust proxy` (`true` или число прокси, например `1`) за обратным прокси |

## Обзор интерфейса

Фронтенд получает обновления в реальном времени через **Server-Sent Events (`GET /api/stream`)** (`live · sse`) с автоматическим переходом на последовательный поллинг (`GET /api/state`, `live · poll`) при обрыве, и поддерживает тёмную и светлую тему (`localStorage`).

- **Шапка:** заголовок `PaperCannon`, серверное время, кнопка выдвижной панели **Settings** и переключатель темы.
- **Левая колонка:**
  - **Best Opportunity & Net PnL:** лучшая текущая возможность по активным биржам/парам и чистый PnL (валовый PnL минус комиссии вывода).
  - **Tickers:** матрица bid/ask по всем 6 биржам с индикаторами здоровья каждой биржи (`ok`/`warn`/`blocked`), метками `WS`, подсказками по задержке/кулдауну, переключателями `on/off` и формой добавления/удаления пар.
  - **Рабочие вкладки:**
    - **Trades:** журнал сделок с поиском по паре/бирже, фильтром прибыльных сделок и экспортом в `CSV` / `JSON`.
    - **Opportunities:** лента возможностей с поиском, фильтром по минимальным bps и экспортом в `CSV` / `JSON`.
    - **Analytics:** SVG-график кривой капитала (Gross vs Net PnL), KPI-сводка (чистый PnL, винрейт, средний чистый спред, объём, максимальная просадка, пропущенные сделки из-за задержки) и таблицы доходности по парам и маршрутам.
    - **Backtest:** запись живого рынка (`Record Live` / `Stop & Save`, до 600 кадров), встроенная волатильная сессия `sample-volatile-session` (60 кадров), детерминированный оффлайн-прогон по пресетам и параметрам, а также таблица сравнения запусков.
- **Правая колонка (Paper trading):**
  - **Управление:** Pause/Resume и Reset.
  - **Balances:** балансы по биржам с предупреждениями о нехватке и индикаторами `+в пути` при включённых on-chain задержках переводов.
  - **Withdrawal fees paid:** разбивка комиссий вывода в `USDT` (с автоматической переоценкой комиссий по активам, цена которых пришла позже).
  - **Rebalance moves:** ручной межбиржевой перевод, статус подтверждения `in_flight` с ETA, история переводов и экспорт `CSV` / `JSON`.

![Аналитика PaperCannon — кривая капитала и разбивка по парам и маршрутам](docs/screenshot-analytics.png)

## Реализм симуляции, бэктестер и алерты

- **On-chain задержки переводов:** включите **On-chain transfer confirmation delays** в **Settings → Simulation realism**, чтобы переводы между биржами переходили в статус `in_flight` на время подтверждения сети (масштабируется через `transfer_delay_scale`, например `0.1` — ускорение в 10×). Средства в пути учитываются, чтобы не запускать повторную дозакупку, и становятся доступны после зачисления.
- **Перепроверка стакана после задержки исполнения:** задайте `execution_latency_ms` и включите **Re-check orderbook after latency**, чтобы моделировать уход ликвидности за время исполнения ордера и отслеживать пропущенные сделки в разделе **Analytics**.
- **Автоматическая переоценка комиссий:** комиссии вывода в базовых активах, списанные до прихода котировки в USDT, фиксируются и автоматически пересчитываются в USDT сразу после получения цены.
- **Оффлайн реплей-бэктестер:** на вкладке **Backtest** можно записать живую сессию или запустить проверку на встроенном наборе `sample-volatile-session`, сравнивая разные пороги спреда, размер сделки, авторебалансировку, сетевые задержки и пресеты без влияния на текущий баланс бумажной торговли.
- **Алерты и вебхуки:** в **Settings → Alerts & webhooks** настраиваются минимальный спред (`alert_min_bps`), звуковые сигналы в браузере через Web Audio API (`alert_sound`), уведомление при остановке по стоп-лоссу (`alert_on_halt`) и HTTPS-вебхуки Discord/Slack/Telegram (`alert_webhook_url`).

## HTTP API

Все маршруты работают на одном домене и порту `3000`:

- `GET /health` — проверка доступности (`{ "status": "ok" }`).
- `GET /api/state` — полный снимок состояния, включая тики, спреды, возможности, `exchange_health`, `recording`, `alerts`, `paper.analytics`, `paper.in_flight`, балансы, сделки, переводы и пресеты.
- `GET /api/stream` — поток Server-Sent Events (SSE) с обновлениями состояния (до 32 одновременных клиентов).
- `GET /api/export?dataset=trades|opportunities|transfers&format=csv|json` — скачивание данных в `CSV` (с защитой от формульных инъекций) или `JSON`.
- `GET /api/replay/recordings` — список встроенных и сохранённых записей рынка.
- `POST /api/replay/record/start` / `POST /api/replay/record/stop` — запуск и остановка с сохранением записи живых тиков.
- `POST /api/replay/run` — `{ "recording_id", "preset_name"?, "overrides"? }` выполняет детерминированный реплей-бэктест и возвращает KPI, кривую капитала и статистику по парам/маршрутам.
- `DELETE /api/replay/recordings/:id` — удаляет пользовательскую запись.
- `GET /api/symbols`, `POST /api/symbols`, `DELETE /api/symbols?symbol=...` — управление списком пар (до 30).
- `PATCH /api/settings` — атомарная валидация и обновление параметров (включая `execution_latency_ms`, `simulate_latency_recheck`, `transfer_delay_enabled`, `transfer_delay_scale`, `alert_min_bps`, `alert_sound`, `alert_on_halt`, `alert_webhook_url`).
- `GET /api/settings/presets`, `POST /api/settings/presets`, `POST /api/settings/presets/activate`, `DELETE /api/settings/presets/:name` — управление пресетами.
- `POST /api/paper/pause`, `POST /api/paper/resume`, `POST /api/paper/rebalance`, `POST /api/paper/transfer`, `POST /api/paper/trading-toggle`, `POST /api/paper/reset` — управление движком бумажной торговли.

### Защита API и безопасность

- **Same-Origin и rate limiting:** на изменяющих маршрутах `/api/*` проверяется `Origin` против `Host` (`403`) и действует лимит `120` запросов в минуту на IP (`429`).
- **Защита вебхуков от SSRF:** `alert_webhook_url` принимает только `https://` на явно разрешённых хостах (`discord.com`, `discordapp.com`, `hooks.slack.com`, `api.telegram.org`) и блокирует IP-адреса, `localhost`, приватные сети, нестандартные порты, редиректы и встроенные учётные данные.
- **Изоляция путей и атомарное хранилище:** идентификаторы записей строго валидируются (`^[A-Za-z0-9_-]{1,48}$`) и ограничиваются каталогом `./data/recordings`, а файлы записываются атомарно через временный файл.
- **Безопасный экспорт CSV:** строковые значения с префиксами формул (`=`, `@`, `+`, `-`, `\t`, `\r`) экранируются перед выгрузкой.
- **Строгая валидация и опциональный Bearer-токен:** проверка диапазонов чисел, белые списки бирж и ключей пресетов, защита от prototype pollution, лимит тела `64 KB` и опциональная Bearer-авторизация через `createApiApp({ apiToken })`.

## Тесты и линтинг

```bash
npm test       # 28 юнит- и API-тестов (tsx --test server/engine.test.ts)
npm run lint   # oxlint + tsc --noEmit для фронтенда и сервера
```

## Ограничения и особенности

- **Локальное сохранение:** состояние и записи реплея атомарно сохраняются в `./data/` (игнорируется Git) и автоматически восстанавливаются при перезапуске сервера.
- **Округление чисел:** балансы и PnL вычисляются в JS `number` с округлением до 8 знаков для quote-валюты (`roundMoney`) и до 10 знаков для базовых активов (`roundAsset`).
- **Региональные ограничения бирж:** отдельные биржи (например, Bybit или SafeTrade) могут ограничивать запросы с IP некоторых дата-центров; в этом случае коннектор автоматически уходит в паузу и отображает статус в индикаторе биржи, пока остальные площадки продолжают работу.
