# ТЗ: @redkern/node-red-prometheus

Джерело: Claude Doc «ТЗ: @redkern/node-red-prometheus» (2026-10-05, Yehor Roshcha). Цей файл є копією ТЗ у репо
(Definition of Done, план екосистеми, розділ 5): кожна вимога має спосіб перевірки, а `npm run verify:requirements`
звіряє, що на кожну вимогу є посилання в коді, тестах, README чи `observability/`. Відступи від ТЗ і стандарту kit
зафіксовані в розділі 13 з причиною (KIT-NR-17).

## 1. Мета

Палітра для інструментації флоу метриками Prometheus: counter, gauge, histogram, summary із захистом від вибуху
кардинальності, власним реєстром і налаштовуваним HTTP-експортом. Замінює `@yroshcha/node-red-contrib-nodered-metrics`.

## 2. Дефекти старого пакета, які ТЗ закриває

| № | Дефект | Вимога |
| --- | --- | --- |
| D1 | Глобальний `promClient.register`: конфлікти з іншими палітрами | PRM-REG-1 |
| D2 | Лейбли з `msg` без ліміту кардинальності | PRM-CARD-* |
| D3 | Жорстко заданий `/metrics` на публічному `httpNode` без налаштування шляху й авторизації | PRM-EXP-1 |
| D4 | Видалення роуту через приватний `_router.stack` Express | PRM-EXP-3 |
| D5 | Типи нод без префікса (`nodered-metric`) | розділ 3 |
| D6 | Лейбл `host` у default metrics дублює лейбл `pod` з Kubernetes SD | PRM-DEF-2 |

## 3. Неймінг

| Що | Значення |
| --- | --- |
| npm / GitHub | `@redkern/node-red-prometheus` / `redkern/node-red-prometheus` |
| Префікс типів | `redkern-prom-` |
| Категорія | `redkern prom` |
| Env | `REDKERN_PROM_ENABLED`, `REDKERN_PROM_INTERNAL_PORT` (дефолт 9550), `REDKERN_PROM_METRICS_TOKEN` (для Bearer auth і обов'язковий для окремого порту; див. розділ 13, В1) |
| settings.js | `redkern.prom` (див. розділ 13, В4: фактичні імена за конвенцією kit) |
| Логи | `[redkern:prom]` |

Типи старого пакета `nodered-metric-config`, `nodered-metric` і `nodered-metrics-exporter` мають відповідники
`redkern-prom-metric-config`, `redkern-prom-metric` і `redkern-prom-exporter`, але автоматичної міграції немає (розділ 13, В5).

Дані, які НЕ змінюються:

- Назви метрик, їхні лейбли і buckets, задані користувачем: від них залежать дашборди і алерти.
- Дефолтний префікс default metrics `nodered_`.
- Автоматична duration-метрика counter: `<name без _total>_duration_seconds`.

Міграція: **не входить** (рішення 2026-11-20). Вимоги PRM-MIG-1..3 і legacy-формат `msg.payload` (PRM-MET-5) зняті
(розділ 13, В5).

## 4. Реєстр

- PRM-REG-1. Палітра створює власний `@prometheus-io/client` `Registry` у замиканні модуля і не пише в глобальний.
  *Перевірка:* `test/unit/registry.test.js`.
- PRM-REG-2. Опція експортера `includeGlobalRegistry` (вимкнена) додає до виводу текст глобального реєстру **власної**
  копії Prometheus client палітри, склеюючи текст так само, як для джерел (PRM-REG-6), без `Registry.merge`. Глобальні реєстри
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
  власний реєстр плюс текстовий вивід усіх джерел, склеєний без `Registry.merge`, тож різні версії клієнта в палітрах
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
- ~~PRM-MET-5~~. Знято разом з міграцією (розділ 13, В5).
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

- PRM-EXP-1. Дефолт — маршрут на Node-RED `httpNode` (звичайний порт 1880), шлях `/redkernMetrics`. Шлях задається в
  exporter-ноді та перевіряється як абсолютний literal path без query, fragment і traversal сегментів.
- PRM-EXP-2. Режим `httpAdmin` (той самий порт, що й Node-RED) з правом `redkern.prom.read`.
- PRM-EXP-3. Public `httpNode` middleware реєструється один раз через публічний API, не через приватний
  `_router.stack`. Коли exporter неактивний, middleware передає запит далі; admin API без активного exporter відповідає
  503. Під час рендерингу метрик помилка повертає 500 і пишеться в лог.
- PRM-EXP-4. Для `httpNode` у редакторі вибирається `none` або Bearer auth. Без авторизації палітра показує
  попередження про доступність метрик усім, хто досягає endpoint, і радить обмежити мережевий доступ. Bearer auth
  використовує `REDKERN_PROM_METRICS_TOKEN` або `redkernPromExporterMetricsToken`. Dedicated port завжди захищений
  Bearer token; Admin API вимагає `adminAuth` та `redkern.prom.read`.
- PRM-EXP-5. На інстанс працює один експортер: друга нода `redkern-prom-exporter` отримує червоний статус і не відкриває порт.

*Перевірка:* `test/unit/listener.test.js`, integration.

## 8. Default metrics

- PRM-DEF-1. Увімкнення на експортері, префікс дефолт `nodered_`.
- PRM-DEF-2. Лейбл `host` опціональний, вимкнений. Вмикається вручну, щоб не ламати існуючі запити.
- PRM-DEF-3. Event loop lag, GC, heap і V8 heap limit входять у default metrics; додатково лічильник деплоїв Node-RED
  `nodered_flows_deploy_total`, кількість активних editor comms-з'єднань `nodered_editor_comms_clients` та вік
  найстарішого з'єднання `nodered_editor_comms_client_age_seconds`, без session/client ID лейблів.

*Перевірка:* `test/unit/default-metrics.test.js`, integration.

## 9. Репо і пакування

- Node.js ^22, ^24 or >=26, Node-RED >= 4.1.0 < 6.0.0, `@prometheus-io/client` 0.16.1.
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
5. Дашборд «Nodered | Runtime overview» працює на метриках нової палітри без змін запитів (з увімкненим лейблом `host`).
6. ~~Перехідний період міграції~~: знято разом з міграцією.
7. Друга нода експортера отримує червоний статус, порт 9550 тримає перша.
8. Джерело з невідомою `version` ігнорується з `warn`; дублікат імені метрики пропускається з `warnOnce`, експорт не ламається.

Критерії 1-4, 7, 8 покриті автотестами; 5 перевіряється в dev на копії продових флоу (етап rc.1).

## 11. Етапи

| Версія | Обсяг |
| --- | --- |
| 1.0.0-alpha.1 | власний реєстр, metric-config, metric |
| 1.0.0-alpha.2 | експортер на окремому порту, default metrics |
| 1.0.0-beta.1 | ліміт кардинальності, таймери |
| 1.0.0-rc.1 | перевірка на продових дашбордах |
| 1.0.0 | перший продакшн-реліз |

Pre-release виходять як GitHub Release з tarball. Виняток із правила kit про публікацію лише 1.0.0 і вище:
одноразова 0.1.0 bootstrap-версія під dist-tag `bootstrap`, не `latest`; production-реліз залишається 1.0.0.

## 12. Відкриті питання

Відкритих питань немає. Ухвалено:

- push через Pushgateway або OTLP не входить в 1.0.0, можливий мінорним релізом пізніше;
- метрики інших палітр redkern збираються в один `/metrics` через `RED.events`, якщо prometheus-палітра встановлена,
  інакше кожна палітра віддає свої на власному порту (PRM-REG-6, PRM-REG-7).

## 13. Відступи (KIT-NR-17)

**В1. Окремий порт лише через kit і лише з токеном (PRM-EXP-1, PRM-EXP-4).** Рішення 2026-11-20: листенер або
кітовський (`createInternalServer`), або той самий порт, що й Node-RED (режим httpAdmin), власного листенера немає.
`createInternalServer` у kit 1.1.0 знає лише роути `auth: 'local'` (loopback) і токен, відомий на момент `kit.init`,
тому:
- токен береться лише з `REDKERN_PROM_METRICS_TOKEN` або `redkernPromExporterMetricsToken`, а не з credentials ноди;
- режиму `allowUnauthenticated` немає: Prometheus завжди надсилає `Authorization: Bearer`;
- без токена kit-листенер не оголошується, експортер у режимі окремого порту червоний (`token required`), режим
  httpAdmin і решта палітри працюють; невалідний токен або порт вимикає всю палітру (поведінка kit, KIT-CFG-7);
- шлях `/redkern/prom/metrics` (routeBase kit), bind `0.0.0.0` обирає kit.
`allowUnauthenticated` і токен з рантайму можна повернути, коли kit отримає їх (пропозиція на kit 1.2.0, KIT-HTTP-6).

**В2. Content-Type у режимі httpAdmin (PRM-EXP-2).** Фасад admin-роутів kit 1.1.0 забороняє media type з
`version=0.0.4`. Тому admin-режим віддає той самий текст 0.0.4 з `text/plain; charset=utf-8`; Prometheus 2.x і 3.x
розбирають `text/plain` як текстовий формат 0.0.4. Окремий порт віддає точний `text/plain; version=0.0.4; charset=utf-8`.

**В3. «503 після видалення експортера» в режимі окремого порту (критерій 4).** У режимі httpAdmin роут лишається і
відповідає 503. У режимі окремого порту kit закриває листенер разом з останнім лізом, тож Prometheus бачить
`connection refused`, `up == 0` і алерт `RedkernPromExporterDown`; httpNode middleware передає запит далі, коли exporter
неактивний. Старого вмісту немає в жодному режимі.

**В4. Імена налаштувань settings.js.** Kit читає налаштування палітри за конвенцією Node-RED з префіксом типу
(`readSettings`), а не з вкладеного об'єкта `redkern.prom`. Фактичні імена: `redkernPromExporterInternalPort`,
`redkernPromExporterMetricsToken`, `redkernPromExporterEnabled`.

**В5. Міграції немає.** Рішення 2026-11-20: legacy-формат `msg.payload` і перехідний період не
постачаються (знято PRM-MIG-1..3, PRM-MET-5, критерій 6). Лейбл `host` у default metrics лишається як опція
`hostLabel` (PRM-DEF-2, вимкнений).

**В6. PRM-MET-7 (`observeAge`) відкладено.** ТЗ прив'язує її до kit 1.1.0 з trace (KIT-TRC-1), але опублікований kit
1.1.0 модуля trace не містить. Операція виходить у палітрі 1.1.0 разом з kit, що його має.

**В8. Налаштовуваний endpoint на `httpNode`.** Рішення 2026-12-10: на вимогу користувача exporter за замовчуванням
віддає агреговані метрики на `httpNode` за шляхом `/redkernMetrics`. Шлях та спосіб авторизації (`none` або Bearer) задаються
в exporter-ноді. Відкритий режим дозволений лише з явним попередженням у редакторі й runtime-лозі; deployment має
обмежити доступ мережею, firewall або ingress policy. Це замінює початкове рішення PRM-EXP-2 не використовувати
`httpNode`; режими dedicated port і `httpAdmin` залишаються як альтернативи.

**В7. Нода `metric` не використовує `k.onInput` kit.** У kit 1.1.0 `onInput` при вимкненій палітрі завершує
повідомлення без `send`, а при переповненні черги віддає помилку; це суперечить PRM-MET-6. Нода `metric` має власний
обробник `input`, який завжди викликає `send(msg)` і `done()`, а kit використовує для логів, статусу і закриття.

## 14. Automatic flow metrics (1.1.0)

Flow metrics are now in scope for the 1.1.0 implementation. The requirements, agreed behavior, acceptance criteria,
and rollout plan are maintained in [spec-1.1.0-flow-metrics.md](spec-1.1.0-flow-metrics.md): PRM-FLW-1, PRM-FLW-2,
PRM-FLW-3, PRM-FLW-4, PRM-FLW-5, PRM-FLW-6, PRM-FLW-7, PRM-FLW-8, PRM-FLW-9, PRM-FLW-10, PRM-FLW-11,
PRM-FLW-12, PRM-FLW-13, PRM-FLW-14, PRM-FLW-15, PRM-FLW-16, PRM-FLW-17, PRM-FLW-18, PRM-FLW-19, PRM-FLW-20,
PRM-FLW-21, PRM-FLW-22, PRM-FLW-23, PRM-FLW-24, PRM-FLW-25, PRM-FLW-26, PRM-FLW-27, PRM-FLW-28, PRM-FLW-29,
PRM-FLW-30 and PRM-FLW-31.
