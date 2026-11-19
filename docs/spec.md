# ТЗ: @redkern/node-red-prometheus

Джерело: Claude Doc «ТЗ: @redkern/node-red-prometheus» (2026-10-05, Yehor Roshcha). Цей файл є копією ТЗ у репо
(Definition of Done, план екосистеми, розділ 5): кожна вимога має спосіб перевірки, а `npm run verify:requirements`
звіряє, що на кожну вимогу є посилання в коді, тестах, README чи `observability/`. Відступи від ТЗ і стандарту kit
зафіксовані в розділі 13 з причиною (KIT-NR-17).

## 1. Мета

Палітра для інструментації флоу метриками Prometheus: counter, gauge, histogram, summary із захистом від вибуху
кардинальності, власним реєстром і експортом на окремий порт. Замінює `@yroshcha/node-red-contrib-nodered-metrics`.

## 2. Дефекти старого пакета, які ТЗ закриває

| № | Дефект | Вимога |
| --- | --- | --- |
| D1 | Глобальний `promClient.register`: конфлікти з іншими палітрами | PRM-REG-1 |
| D2 | Лейбли з `msg` без ліміту кардинальності | PRM-CARD-* |
| D3 | `/metrics` на `httpNode`, тобто на публічному порту | PRM-EXP-1 |
| D4 | Видалення роуту через приватний `_router.stack` Express | PRM-EXP-3 |
| D5 | Типи нод без префікса (`nodered-metric`) | розділ 3 |
| D6 | Лейбл `host` у default metrics дублює лейбл `pod` з Kubernetes SD | PRM-DEF-2 |

## 3. Неймінг

| Що | Значення |
| --- | --- |
| npm / GitHub | `@redkern/node-red-prometheus` / `redkern/node-red-prometheus` |
| Префікс типів | `redkern-prom-` |
| Категорія | `redkern prom` |
| Env | `REDKERN_PROM_ENABLED`, `REDKERN_PROM_INTERNAL_PORT` (дефолт 9550), `REDKERN_PROM_HOST`, `REDKERN_PROM_METRICS_TOKEN` (альтернатива credentials експортера) |
| settings.js | `redkern.prom` (див. розділ 13, В4: фактичні імена за конвенцією kit) |
| Логи | `[redkern:prom]` |

| Старий | Новий |
| --- | --- |
| `nodered-metric-config` | `redkern-prom-metric-config` |
| `nodered-metric` | `redkern-prom-metric` |
| `nodered-metrics-exporter` | `redkern-prom-exporter` |

Дані, які НЕ змінюються:

- Назви метрик, їхні лейбли і buckets, задані користувачем: від них залежать дашборди і алерти.
- Дефолтний префікс default metrics `nodered_`.
- Автоматична duration-метрика counter: `<name без _total>_duration_seconds`.

Міграція:

- PRM-MIG-1. Палітра реєструє плагін типу `redkern-migration-descriptor` зі своїм дескриптором (MIG-ARCH-1), окремого
  HTTP-роуту немає. Дескриптор містить мапінг трьох типів з портами і `configRefs`, legacy-лейбл `host` і підтримку
  legacy-формату `msg.payload`. Нова палітра пише у власний реєстр, а не в дефолтний реєстр prom-client, тож під час
  співіснування зі старою палітрою повторної реєстрації метрик немає, а її серії відрізняються від старих портом
  ендпоінта (PRM-MIG-3).
  *Перевірка:* `test/unit/migration.test.js` (мапінг, поля дескриптора = defaults нових типів, credentials).
- PRM-MIG-2. **Scrape-конфіг.** Стара палітра віддає `/metrics` на порту `httpNode`, нова на 9550. Перед міграцією
  першого табу Prometheus має скрейпити обидва ендпоінти (анотації поду або ServiceMonitor), інакше метрики мігрованих
  табів зникнуть з дашбордів. Старий ендпоінт прибирається зі scrape-конфігу лише після видалення старої палітри з образу.
  *Перевірка:* README, розділ «Migration», і рев'ю Helm values перед хвилею 2.
- PRM-MIG-3. **Перехідний період.** Поки таби мігруються по одному, одна й та сама метрика рахується у двох реєстрах:
  старі таби пишуть у стару конфіг-ноду, мігровані в нову (MIG-APP-5). Для counter і histogram це коректно: кожна серія
  рахує лише свої інкременти, і `sum` по двох ендпоінтах дає правильний підсумок. Для gauge значення з двох ендпоінтів
  неоднозначні до завершення міграції, тож README радить мігрувати таби з gauge-метриками одним кроком.
  *Перевірка:* README, розділ «Migration»; критерій приймання 6 у dev.

## 4. Реєстр

- PRM-REG-1. Палітра створює власний `prom-client` `Registry` у замиканні модуля і не пише в глобальний.
  *Перевірка:* `test/unit/registry.test.js`.
- PRM-REG-2. Опція експортера `includeGlobalRegistry` (вимкнена) додає до виводу текст глобального реєстру **власної**
  копії prom-client палітри, склеюючи текст так само, як для джерел (PRM-REG-6), без `Registry.merge`. Глобальні реєстри
  інших палітр із цієї копії не видно: вони потрапляють у `/metrics` лише через протокол kit.
  *Перевірка:* `test/integration/node-red.test.js`.
- PRM-REG-3. Референс-каунтинг метрик між деплоями зберігається: redeploy не дублює і не скидає метрики без змін
  конфігурації. *Перевірка:* unit і integration (повний redeploy через `setFlows`).
- PRM-REG-4. Зміна типу або лейблів існуючої метрики перестворює її з попередженням, а не кидає виняток.
  *Перевірка:* `test/unit/registry.test.js`.
- PRM-REG-5. `ensure`-семантика: кілька конфіг-нод з однаковою назвою і однаковим контрактом ділять одну метрику; різний
  контракт дає червоний статус другої ноди. *Перевірка:* unit і integration.
- PRM-REG-6. Prometheus-палітра це приймач метрик інших палітр redkern за протоколом kit (KIT-MET-1, KIT-MET-2,
  KIT-MET-3). Джерело приходить подією `redkern:metrics:register` як об'єкт `{ version: 1, domain, contentType, metrics() }`;
  приймач на старті надсилає `redkern:metrics:discover`, і вже запущені палітри оголошуються повторно. `/metrics` віддає
  власний реєстр плюс текстовий вивід усіх джерел, склеєний без `Registry.merge`, тож різні версії prom-client у палітрах
  не конфліктують. Приймаються лише джерела, чий contentType як media type дорівнює text/plain з параметром version=0.0.4,
  інші параметри на кшталт charset дозволені (KIT-MET-2), а сам /metrics віддається в тому ж форматі. Якщо ім'я метрики
  трапляється в кількох джерелах, приймач пише `warnOnce` і пропускає дублікат, а не ламає експорт; перемагає власний
  реєстр, далі джерела в порядку оголошення. Об'єкт з невідомою `version` ігнорується з `warn`.
  *Перевірка:* `test/unit/receiver.test.js`, integration.
- PRM-REG-7. Без prometheus-палітри інші палітри від неї не залежать: кожна віддає свої метрики на власному порту з
  таблиці доменів kit через `createInternalServer`. Назви метрик в обох варіантах однакові.
  *Перевірка:* поза цим пакетом (gateway 1.0.x уже так працює); README описує поведінку.

## 5. Метрики

- PRM-MET-1. Типи: counter (з опцією duration-гістограми), gauge, histogram, summary. *Перевірка:* unit.
- PRM-MET-2. Операції: `inc`, `dec`, `set`, `observe`, `startTimer`/`stopTimer` через `msg` для вимірювання ділянки флоу.
  *Перевірка:* integration.
- PRM-MET-3. Значення і лейбли через TypedInput (`msg`, `flow`, `global`, `env`, `num`, `str`). JSONata не підтримується.
  *Перевірка:* integration (msg, flow, global, num, str; env через `NR_FLOW_NAME`).
- PRM-MET-4. Автолейбли `step`, `status`, `process` зберігаються. *Перевірка:* integration.
- PRM-MET-5. Legacy-формат `msg.payload = { op, val, labels }` підтримується для нод з migrate. *Перевірка:* integration.
- PRM-MET-6. Нода метрики ніколи не зупиняє флоу: помилка запису метрики дає `warnOnce`, `msg` проходить далі.
  *Перевірка:* integration (зокрема з `REDKERN_PROM_ENABLED=false`).
- PRM-MET-7. Операція `observeAge` для histogram: спостерігає `now - msg.redkern.trace.startedAt` у секундах (KIT-TRC-1),
  тож нода в кінці ланцюжка kafka → флоу → redis → gateway дає end-to-end латентність без function-нод. Без trace у `msg`
  операція нічого не спостерігає і рахує `redkern_prom_trace_missing_total{metric}`. Потребує kit 1.1.0, тож виходить у
  1.1.0 палітри. *Стан:* відкладено; kit 1.1.0 вийшов без модуля trace (KIT-TRC), див. розділ 13, В5.
- PRM-MET-8. Репо містить у `observability/` не лише дашборди, а й `PrometheusRule` з алертами на дропи серій
  (`redkern_prom_dropped_series_total`) і на відсутність скрейпу експортера. *Перевірка:* `check:pack`.

## 6. Кардинальність

- PRM-CARD-1. `maxSeriesPerMetric` (дефолт 1000) на конфіг-ноді метрики.
- PRM-CARD-2. Нові комбінації лейблів понад ліміт відкидаються; існуючі серії продовжують оновлюватися.
- PRM-CARD-3. Лічильник `redkern_prom_dropped_series_total{metric}` і жовтий статус ноди при дропах.
- PRM-CARD-4. Allowlist значень лейбла (опціонально): значення поза списком замінюються на `other`.

*Перевірка:* `test/unit/cardinality.test.js`, `test/unit/registry.test.js`, integration (жовтий статус).

## 7. Експорт

- PRM-EXP-1. Дефолт: окремий HTTP-листенер через `createInternalServer` з kit на порту 9550 з таблиці доменів kit
  (перевизначається `REDKERN_PROM_INTERNAL_PORT`), `host` з конфігу або env. *Див. розділ 13, В1.*
- PRM-EXP-2. Режим `httpAdmin` з правом `redkern.prom.read` як альтернатива. Режиму `httpNode` немає. *Див. В2.*
- PRM-EXP-3. Роут реєструється один раз у замиканні палітри (`createRouteRegistry`); без активного експортера відповідь 503.
- PRM-EXP-4. Роут `/metrics` має власний клас авторизації (KIT-HTTP-6): токен `metrics`, окремий від токенів інших
  палітр, або явний прапорець `allowUnauthenticated` для скрейпу всередині кластера, де мережу ізолює Kubernetes.
  Prometheus скрейпить IP пода, тож режим `auth: 'local'` для `/metrics` не підходить.
- PRM-EXP-5. На інстанс працює один експортер: друга нода `redkern-prom-exporter` отримує червоний статус і не відкриває порт.

*Перевірка:* `test/unit/listener.test.js`, integration.

## 8. Default metrics

- PRM-DEF-1. Увімкнення на експортері, префікс дефолт `nodered_`.
- PRM-DEF-2. Лейбл `host` опціональний, вимкнений. Для migrate вмикається, щоб не ламати існуючі запити.
- PRM-DEF-3. Event loop lag, GC і heap входять у default metrics; додатково лічильник деплоїв Node-RED
  `nodered_flows_deploy_total`.

*Перевірка:* `test/unit/default-metrics.test.js`, integration.

## 9. Репо і пакування

- Node.js >= 22, Node-RED >= 4.1.0 < 6.0.0, `prom-client` ^15.
- PRM-UI-1. **Вигляд у редакторі** за стандартом kit (розділ 8.1): помаранчевий колір, мотив «шкала-півколо» зі знаком
  дії для `metric` і `exporter`; `paletteLabel` і підписи за замовчуванням (назва метрики, порт експортера) з каталогу.
  `label` конфіг-ноди `metric-config` показує ім'я і тип метрики, щоб у списку конфіг-нод їх можна було розрізнити;
  підписи портів у message catalog. *Перевірка:* `npm run check:editor`, рев'ю в редакторі.
- `files`-whitelist; Grafana-дашборди і PrometheusRule в `observability/` (не в `examples/`, KIT-NR-13); приклади флоу
  в `examples/`.
- Код у `.html` в IIFE.
- PRM-NR-1. Пакет відповідає всім правилам [Node-RED Creating Nodes](https://nodered.org/docs/creating-nodes/) за
  переліком KIT-NR-1..17 стандарту kit (розділ 8.2); `npx node-red-dev validate` у CI без помилок, після 1.0.0 пакет
  додано у Flow Library. Відступи фіксуються в цьому ТЗ з причиною (KIT-NR-17). *Перевірка:* CI (`validate:node-red`,
  `check:pack`, `check:editor`).

## 10. Критерії приймання

1. Стара і нова палітри одночасно: жодного конфлікту імен метрик і роутів.
2. 10 000 унікальних значень лейбла дають рівно `maxSeriesPerMetric` серій і відповідний лічильник дропів.
3. Redeploy без змін не скидає лічильники.
4. Видалення експортера дає 503, а не 404 чи старий вміст (див. В3 для режиму окремого порту).
5. Дашборд «Nodered | Runtime overview» працює на метриках нової палітри без змін запитів (з увімкненим legacy-лейблом `host`).
6. Під час перехідного періоду Prometheus скрейпить обидва ендпоінти; `sum(rate(...))` по counter-метриці дає те саме
   значення, що до міграції.
7. Друга нода експортера отримує червоний статус, порт 9550 тримає перша.
8. Джерело з невідомою `version` ігнорується з `warn`; дублікат імені метрики пропускається з `warnOnce`, експорт не ламається.

Критерії 1-4, 7, 8 покриті автотестами; 5 і 6 перевіряються в dev на копії продових флоу (етап rc.1).

## 11. Етапи

| Версія | Обсяг |
| --- | --- |
| 1.0.0-alpha.1 | власний реєстр, metric-config, metric |
| 1.0.0-alpha.2 | експортер на окремому порту, default metrics |
| 1.0.0-beta.1 | ліміт кардинальності, таймери |
| 1.0.0-rc.1 | migrate і перевірка на продових дашбордах |
| 1.0.0 | перший продакшн-реліз |

У npm публікується лише 1.0.0 і вище; pre-release виходять як GitHub Release з tarball (стандарт kit, розділ 8).

## 12. Відкриті питання

Відкритих питань немає. Ухвалено:

- push через Pushgateway або OTLP не входить в 1.0.0, можливий мінорним релізом пізніше;
- метрики інших палітр redkern збираються в один `/metrics` через `RED.events`, якщо prometheus-палітра встановлена,
  інакше кожна палітра віддає свої на власному порту (PRM-REG-6, PRM-REG-7).

## 13. Відступи (KIT-NR-17)

**В1. Власний листенер замість `createInternalServer` (PRM-EXP-1, PRM-EXP-4).** У kit 1.1.0 `createInternalServer`
приймає лише роути `auth: 'local'` (тільки loopback) або токен, відомий на момент `kit.init` з env/settings. Prometheus
скрейпить IP пода, а PRM-EXP-4 вимагає ще й режим `allowUnauthenticated` і токен з credentials експортера. Тому палітра
має мінімальний листенер (`lib/listener.js`) на примітивах kit (`extractToken`, `secureCompare`, `withTimeout`) з тими
самими обмеженнями: `exclusive` bind, ліміт паралельних запитів, таймаути заголовків і обробника, без query-токенів.
Повернення до kit: щойно kit отримає `auth: 'none'` і токен з рантайму (пропозиція на kit 1.2.0, KIT-HTTP-6).

**В2. Content-Type у режимі httpAdmin (PRM-EXP-2).** Фасад admin-роутів kit 1.1.0 забороняє media type з
`version=0.0.4`. Тому admin-режим віддає той самий текст 0.0.4 з `text/plain; charset=utf-8`; Prometheus 2.x і 3.x
розбирають `text/plain` як текстовий формат 0.0.4. Окремий порт віддає точний `text/plain; version=0.0.4; charset=utf-8`.

**В3. «503 після видалення експортера» в режимі окремого порту (критерій 4).** У режимі httpAdmin роут лишається і
відповідає 503. У режимі окремого порту листенер закривається разом з експортером (порт не тримається без власника),
тож Prometheus бачить `connection refused`, `up == 0` і алерт `RedkernPromExporterDown`; старого вмісту немає в жодному
режимі.

**В4. Імена налаштувань settings.js.** Kit читає налаштування палітри за конвенцією Node-RED з префіксом типу
(`readSettings`), а не з вкладеного об'єкта `redkern.prom`. Фактичні імена: `redkernPromExporterHost`,
`redkernPromExporterInternalPort`, `redkernPromExporterMetricsToken`, `redkernPromExporterEnabled`.

**В5. PRM-MET-7 (`observeAge`) відкладено.** ТЗ прив'язує її до kit 1.1.0 з trace (KIT-TRC-1), але опублікований kit
1.1.0 модуля trace не містить. Операція виходить у палітрі 1.1.0 разом з kit, що його має.

**В6. Нода `metric` не використовує `k.onInput` kit.** У kit 1.1.0 `onInput` при вимкненій палітрі завершує
повідомлення без `send`, а при переповненні черги віддає помилку; це суперечить PRM-MET-6. Нода `metric` має власний
синхронний обробник `input`, який завжди викликає `send(msg)` і `done()`, а kit використовує для логів, статусу і закриття.

**В7. Форма дескриптора migrate.** JSON Schema migrate (MIG-ARCH-1) ще не опублікована, тож форма дескриптора
(`lib/migration.js`) попередня: `types[]` з `from`, `to`, `when`, `ports`, `configRefs`, `keep`, `set`, `foldInto`.
`migrateFlow()` у тому ж модулі є еталонною реалізацією, на якій тести перевіряють мапінг. Після публікації схеми
дескриптор приводиться до неї до 1.0.0.
