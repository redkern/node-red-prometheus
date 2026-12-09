# ТЗ на доробку: flow metrics у @redkern/node-red-prometheus 1.1.0

Статус: flow metrics реалізовано; `1.1.0-rc.2` — поточний release candidate, stable-реліз очікує dev performance gate.
Палітра 1.0.1 уже в проді, тому початкове ТЗ збережене окремим файлом. Вимоги `PRM-FLW-*` перенесено в [spec.md](spec.md)
і перевіряються через `npm run verify:requirements`. Spike з розділу 13 виконано для версій Node-RED, перелічених у CI.

## 1. Мета

Автоматичні метрики по кожному tab (flow) і, опційно, по типах нод без жодної зміни флоу і без deploy. Збір через
офіційний Node-RED Hooks API. Цільовий масштаб: інстанс зі 180 tabs, десятки мільйонів подій на добу на платформу.

Питання, на які мають відповідати метрики:

- який tab дає найбільший потік і де він виріс;
- де ростуть помилки, з розбивкою по tab і типу ноди;
- який flow замовк (consumer, scheduler, webhook перестав отримувати події);
- які ноди повільні (function, http request, Snowflake, gateway).

## 2. Рішення

- Доробка всередині `@redkern/node-red-prometheus`, а не окремий пакет: той самий власний реєстр (PRM-REG-1), той самий
  `/metrics` і експортер (розділ 7 spec.md), той самий захист кардинальності (розділ 6 spec.md).
- **Вимкнено за замовчуванням.** Оновлення продової 1.0.1 до 1.1.0 без зміни налаштувань нічого не змінює ні в
  поведінці, ні в продуктивності.
- Payload повідомлень не читається взагалі. Лише ID, типи нод і час.

## 3. Налаштування

Імена за конвенцією kit (розділ 13 spec.md, В4). Env має пріоритет над settings.js, далі дефолт.

| Env | settings.js | Тип, дефолт | Зміст |
| --- | --- | --- | --- |
| `REDKERN_PROM_FLOWS_ENABLED` | `redkernPromExporterFlowsEnabled` | bool, `false` | Вмикає збір |
| `REDKERN_PROM_FLOWS_LEVEL` | `redkernPromExporterFlowsLevel` | enum `flow` \| `node`, `flow` | `node` додає лейбл `node_type` і тривалість |
| `REDKERN_PROM_FLOWS_NODE_TYPES` | `redkernPromExporterFlowsNodeTypes` | list, `function,http request` | Типи нод для рівня `node`; дефолт лишається вузьким, без Redkern-нод |
| `REDKERN_PROM_FLOWS_SAMPLE_RATE` | `redkernPromExporterFlowsSampleRate` | float 0..1, `0.01` | Частка повідомлень для вимірювання тривалості |
| `REDKERN_PROM_FLOWS_MAX_FLOWS` | `redkernPromExporterFlowsMaxFlows` | int, `500` | Ліміт tabs із власними серіями |
| `REDKERN_PROM_FLOWS_EXCLUDE` | `redkernPromExporterFlowsExclude` | list, порожній | ID tabs, які не рахуються |
| `REDKERN_PROM_FLOWS_BUCKETS` | `redkernPromExporterFlowsBuckets` | list float, `0.001,0.005,0.025,0.1,0.5,2.5,10` | Buckets тривалості, секунди |

- PRM-FLW-1. Невалідне значення будь-якого параметра вимикає лише flow metrics з `error` у лозі
  (`FLOWS_CONFIG_INVALID`) і `redkern_prom_flows_enabled 0`; решта палітри працює. *Перевірка:* unit.
- PRM-FLW-2. Зміна налаштувань діє після рестарту Node-RED; гарячого перемикання немає. *Перевірка:* README.

## 4. Збір

- PRM-FLW-3. При `enabled=true` палітра в замиканні модуля реєструє хуки `onSend.redkern-prom-flows`,
  `onReceive.redkern-prom-flows`, `onComplete.redkern-prom-flows` через `RED.hooks.add`, один раз на процес. При
  `enabled=false` жоден хук не реєструється. *Перевірка:* integration (хуки присутні або відсутні в `RED.hooks.has`).
- PRM-FLW-4. Збір не залежить від наявності нод палітри у флоу; для віддачі метрик потрібен експортер
  (`redkern-prom-exporter`), як і для решти метрик. Без експортера збір працює, але `redkern_prom_flows_enabled`
  сигналізує стан у лозі при старті (`FLOWS_NO_EXPORTER`, `warnOnce`). *Перевірка:* integration.
- PRM-FLW-5. Помилки рахуються через log handler рівня `error` для повідомлень із полем `z` (ноди), а не через
  `onComplete` з error, щоб `done(err)` і `node.error(err, msg)` не рахувались двічі. *Перевірка:* integration
  (обидва шляхи дають рівно +1).
- PRM-FLW-6. Хуки синхронні, не повертають Promise, не змінюють `msg` і event-об'єкти, не викликають
  `cloneMessage`. *Перевірка:* unit (frozen msg), рев'ю.

## 5. Метрики

Усі метрики з префіксом `nodered_flow_` (як дефолтний префікс `nodered_` default metrics, PRM-DEF-1).

| ID | Метрика | Тип | Лейбли | Джерело |
| --- | --- | --- | --- | --- |
| PRM-FLW-7 | `nodered_flow_messages_sent_total` | counter | `flow_id` | `onSend`, за tab ноди-джерела, по кожному event у масиві |
| PRM-FLW-8 | `nodered_flow_messages_received_total` | counter | `flow_id` [, `node_type`] | `onReceive`, за tab ноди-отримувача |
| PRM-FLW-9 | `nodered_flow_messages_completed_total` | counter | `flow_id` [, `node_type`] | `onComplete` |
| PRM-FLW-10 | `nodered_flow_errors_total` | counter | `flow_id` [, `node_type`] | log handler (PRM-FLW-5) |
| PRM-FLW-11 | `nodered_flow_last_activity_timestamp_seconds` | gauge | `flow_id` | будь-який з хуків |
| PRM-FLW-12 | `nodered_flow_node_duration_seconds` | histogram | `flow_id`, `node_type` | `onReceive` → `onComplete`, лише рівень `node`, вибірка |
| PRM-FLW-13 | `nodered_flow_info` | gauge = 1 | `flow_id`, `flow_name`, `folder`, `disabled` | стан відомих tabs на `flows:started`; `other` не має info-серії |

- Лейбл у квадратних дужках є лише на рівні `node` і лише для типів із `NODE_TYPES`; інші типи потрапляють у
  `node_type="other"`.
- Inflight не віддається gauge-ем: ноди на кшталт `delay`, `join`, `batch` легально тримають повідомлення.
  Застрягання видно через `received - completed` у PromQL (рецепт у README).
- PRM-FLW-14. `flow_name` і `folder` є лише в `nodered_flow_info`; решта метрик несе тільки `flow_id`, тож
  перейменування tab не рве часові ряди. Join у Grafana через `* on(flow_id) group_left(flow_name, folder)`.
  *Перевірка:* integration (rename tab, лічильники того самого `flow_id` продовжуються).
- PRM-FLW-15. `folder` береться з layout-ноди `@redkern/node-red-flow-folders`, якщо вона є у флоу (контракт поля
  фіксує ТЗ flow-folders); інакше `folder=""`. Жорсткої залежності від flow-folders немає. *Перевірка:* integration з
  фікстурою layout-ноди.

## 6. Прив'язка до tab

- PRM-FLW-16. `flow_id` дорівнює ID tab верхнього рівня. Для нод усередині subflow (зокрема вкладених) ID
  визначається підйомом по батьківських flow до tab, у якому стоїть екземпляр subflow. Результат кешується в `Map`
  по ID ноди і скидається на `flows:started`. *Перевірка:* integration (subflow у subflow, два екземпляри в різних tabs).
- PRM-FLW-17. Якщо tab визначити не вдалося (невідома структура рантайму), використовується `node.z` і `warnOnce`
  `FLOWS_UNRESOLVED_FLOW`; повідомлення не губиться. *Перевірка:* unit.
- Глобальні config-ноди і ноди без `z` не рахуються.

## 7. Кардинальність

- PRM-FLW-18. Не більше `MAX_FLOWS` значень `flow_id` загалом; одне зарезервоване для `other`, тому власні ID мають
  не більше `MAX_FLOWS - 1` tabs. Нові tabs понад ліміт рахуються в `flow_id="other"`, плюс
  `redkern_prom_dropped_series_total{metric}` (PRM-CARD-3). *Перевірка:* unit.
- PRM-FLW-19. Рівень `node` дає не більше `MAX_FLOWS × (|NODE_TYPES| + 1)` серій на метрику; лейбла `node_id` немає.
  *Перевірка:* unit.
- PRM-FLW-20. Tabs із `EXCLUDE` не мають жодних серій. Вимкнені tabs мають лише `nodered_flow_info` із
  `disabled="true"` для інвентаризації; лічильники, активність і тривалість для них не створюються.
  *Перевірка:* integration.
- Оцінка для найбільшого інстансу: 180 tabs, рівень `flow`, 6 метрик: близько 1 100 серій на pod. Рівень `node` з
  двома типами плюс histogram на 7 buckets: близько 180 × 3 × 10 ≈ 5 400 серій на метрику тривалості. README містить
  таку таблицю з формулою.

## 8. Продуктивність і безпека

- PRM-FLW-21. Шлях хуків лічильників без виділення пам'яті: лічильники лежать у попередньо створених слотах
  (`Map` tab → об'єкт чисел), перенесення в `@prometheus-io/client` відбувається лише під час скрейпу (`collect`).
  Виняток — вимірювання тривалості для вибраних повідомлень за PRM-FLW-23. *Перевірка:* bench, рев'ю.
- PRM-FLW-22. Мітка часу для `last_activity` береться з грубого годинника (змінна, яку оновлює `setInterval` раз на
  секунду, `unref`), а не `Date.now()` на кожне повідомлення. *Перевірка:* unit.
- PRM-FLW-23. Тривалість вимірюється лише для вибірки `SAMPLE_RATE` і лише для типів із `NODE_TYPES`. Старт
  зберігається у `WeakMap` по об'єкту `msg` (значення: ID ноди → `process.hrtime.bigint()`), тож пам'ять не тече,
  коли нода не викликає `done`. *Перевірка:* bench (heap стабільний після 10 млн повідомлень).
- PRM-FLW-24. Виняток усередині хука перехоплюється і ніколи не впливає на маршрутизацію. Після 100 винятків
  поспіль хуки знімаються (`RED.hooks.remove("*.redkern-prom-flows")`), `error` у лозі
  (`FLOWS_DISABLED_AFTER_ERRORS`), `redkern_prom_flows_enabled 0`, `redkern_prom_flows_hook_errors_total` росте.
  *Перевірка:* unit з інжекцією помилки.
- PRM-FLW-25. Bench (`scripts/bench.js`) окремо вимірює ланцюжок із 10 нод без хуків і з трьома no-op Hooks API
  callbacks; останній є базою для оцінки накладних витрат саме логіки палітри. На 1 млн повідомлень, Node 22,
  додаткова втрата пропускної здатності має бути не більшою за 5% для рівня `flow` і 10% для рівня `node` із sample
  0.01. Повна вартість диспетчера hooks проти ланцюжка без хуків також друкується, але не входить у ці пороги.
  CI використовує 100 000 повідомлень × 3 раунди й падає при перевищенні порогів. *Перевірка:* `npm run bench` у CI.

## 9. Життєвий цикл

- PRM-FLW-26. Повний і частковий deploy не скидають лічильники існуючих tabs (аналог PRM-REG-3).
  *Перевірка:* integration (`setFlows` full і nodes).
- PRM-FLW-27. Серії видалених tabs прибираються на наступному `flows:started`; `nodered_flow_info` перебудовується
  повністю. *Перевірка:* integration.
- PRM-FLW-28. Майстер і воркери рахують незалежно; агрегація по pod у Prometheus. Лейбла `pod` палітра не додає
  (PRM-DEF-2). *Перевірка:* README.

## 10. Самоспостереження і observability

- PRM-FLW-29. Метрики самого збору: `redkern_prom_flows_enabled` (gauge 0/1),
  `redkern_prom_flows_hook_errors_total`, `redkern_prom_flows_unresolved_total`. *Перевірка:* unit.
- PRM-FLW-30. `observability/grafana-dashboard.json` отримує секцію «Flows»: топ tabs за потоком, частка помилок по tab
  і `folder`, мовчазні flows, `received - completed`, p95 тривалості по `node_type`. Ці панелі також додаються окремим
  рядком до продового «Nodered | Runtime overview»; це цільовий production dashboard. *Перевірка:* `check:pack`,
  рев'ю на dev.
- PRM-FLW-31. `observability/prometheus-rule.yaml` отримує алерти:
  - `RedkernFlowErrorRateHigh`: частка помилок понад 5% за 10 хв по `flow_id`;
  - `RedkernFlowSilent`: шаблон з `flow_id=~"..."` і порогом, який команда заповнює для критичних flows;
  - `RedkernFlowMetricsDisabled`: `redkern_prom_flows_enabled == 0` при очікуваному увімкненні.
  *Перевірка:* `check:pack`, `promtool check rules` у CI.

## 11. Критерії приймання

1. `enabled=false`: результат bench у межах шуму від 1.0.1, хуків у `RED.hooks` немає.
2. 180 tabs із фікстури: рівно 180 значень `flow_id` у `nodered_flow_info`, серій не більше оцінки з розділу 7.
3. Перейменування tab не скидає `nodered_flow_messages_received_total` цього `flow_id`.
4. Subflow у двох tabs: повідомлення рахуються у відповідних tabs, а не в subflow.
5. `done(err)` і `node.error(err, msg)` дають рівно по +1 до `errors_total`.
6. Інжекція винятку в хук: повідомлення доходять, після 100 винятків хуки зняті, `enabled 0`.
7. Bench у межах бюджету PRM-FLW-25; heap стабільний після 10 млн повідомлень.
8. На dev-копії продових флоу дашборд показує всі tabs, накладні витрати в Grafana (CPU, event loop lag) у межах
   бюджету.

Критерії 1-6 покриті автотестами; для критерію 7 CI перевіряє benchmark-бюджет і 10 млн повідомлень у heap stress
тесті. 2026-12-09 локальний heap stress test на Node-RED 5.0.10 / Node.js 26.13.1 пройшов: sampled node mode,
1-node graph, sample rate 0.01, повний GC після кожного мільйона повідомлень, межа приросту retained heap 16 MiB.
Після 10 млн повідомлень heap становив 24.4 MiB проти 24.4 MiB після warm-up; усі проміжні виміри були 24.3–24.4 MiB.
Дослідження попереднього падіння test-helper на 4 GiB виявило, що Proxy-обгортка `send` зберігала повідомлення після
відновлення Sinon sandbox. Benchmark тепер відновлює prototype descriptors і `send` на runtime-вузлах перед вимірюванням.

2026-12-08 локально перевірено санітизовану копію наданого flow: збережено 6 tabs і wiring, 353 runtime-вузли замінено
на no-op stubs, а на кожному tab додано одноразовий синтетичний ланцюжок.
Bearer-token scrape повернув flow/runtime метрики для всіх 6 tabs; усі 13 запитів у dashboard пакета виконалися, 11
повернули серії. Два запити без серій очікувані для цього короткого прогону: подій помилок і cardinality drops не було.
У наданому `Nodered | Runtime overview` без змін виконано всі 31 PromQL target; heap projection потребує довшої історії,
а `process_open_fds` недоступна на macOS.

Додатковий локальний stress test на Node-RED 5.0.10 / Node.js 26.13.1 використав ті самі 6 tabs і wiring, 351
runtime-вузол як no-op stubs та 57 точок подачі. У кожному з трьох paired-прогонів було 114 000 синтетичних input
повідомлень і близько 926 000 node invocations. CPU time на input: `disabled` 51.69 µs, no-op hooks 58.05 µs,
`level=flow` 57.39 µs, `level=node` з sample rate 0.01 — 61.09 µs. Event-loop lag p95/p99: no-op hooks 92/98 ms,
`flow` 88/90 ms, sampled `node` 94/111 ms. Ці показники — локальний високонавантажений runtime-тест, не production SLO.

Після профілювання гарячих шляхів у `onReceiveNode`, `onSend`, `onCompleteNode`, `resolveSlot` і `recordNodeType`
додано кеш слотів node-level counters із перевіркою ідентичності flow slot та типу ноди. Unit-тест перевіряє оновлення
кешу при зміні flow, redeploy та типу ноди; повний coverage прогін після зміни пройшов (88 тестів, 100% statement,
branch, function і line coverage).

2026-12-09 standalone тест повторено після оптимізації на Node-RED 5.0.10 / Node.js 26.13.1 у трьох раундах:
синтетичний граф мав 6 tabs, 351 workload-вузол (57 джерел і 294 pass-through stubs), 8 активних stubs на повідомлення.
Кожен раунд обробив 114 000 входів і рівно 912 000 `onReceive` invocations у режимах із flow metrics. Медіана CPU
time з process counters на input: no-op hooks 12.34 µs, `level=flow` 13.91 µs (+12.7% до no-op), sampled
`level=node` з rate 0.01 — 15.53 µs (+25.9%). Для порівняння, до оптимізації медіани були 14.22, 16.05 і 18.21 µs
відповідно (+12.9% і +28.1% до no-op для flow/node). Це свідчить про менший виміряний оверхед у цьому тесті, але
не є production SLO. Максимум p99 event-loop lag у односекундних scrape-вікнах (медіана трьох раундів): no-op 32.7 ms,
`flow` 36.6 ms, sampled `node` 24.5 ms. Усі раунди завершилися; у режимах flow/node підтверджено всі 6 `flow_info`
серій і очікувані лічильники повідомлень.

Цей process-CPU тест перевищує відсоткові межі 5%/10%, визначені для окремого CI benchmark, але метрика та джерело
навантаження відрізняються від benchmark harness. Harness тепер відновлює test-helper instrumentation і чергує режими
між раундами. На цій macOS-машині результати все ще залежать від зовнішнього CPU навантаження: локально зафіксовано як
проходження, так і падіння gate; тому остаточне підтвердження performance gate — CI на чистих runners, а не цей локальний
результат.
У навантажувальних тестах бізнес-логіка була замінена безпечними заглушками; standalone-граф не відтворював wiring
наданого flow і не запускався на dev Node-RED. Production-like перевірку критерію 8 явно відкладено для релізу 1.1.0;
вона залишається невиконаною post-release перевіркою і має бути завершена до наступного stable-релізу.

## 12. Етапи і розкатка

| Версія | Обсяг |
| --- | --- |
| 1.1.0-alpha.1 | spike (розділ 13), рівень `flow`, лічильники, `info` |
| 1.1.0-beta.1 | рівень `node`, тривалість, захист PRM-FLW-24, bench у CI |
| 1.1.0-rc.1 | flow dashboard, alerts, інтеграційні тести |
| 1.1.0-rc.2 | runtime dashboard gauges, локальна перевірка санітизованої копії flow; dev perf gate лишається |
| 1.1.0 | реліз; увімкнення в проді поетапно |

Розкатка в проді: оновлення до 1.1.0 з вимкненим збором; далі увімкнення на одній групі воркерів, порівняння CPU і
event loop lag із сусідніми за 1-2 доби; далі всі воркери; майстер останнім.

PRM-MET-7 (`observeAge`, розділ 13 spec.md, В6) у 1.1.0 не входить, якщо kit на момент релізу не дає
`startedAt` у trace; flow metrics від нього не залежать.

## 13. Spike перед alpha.1

Перевірити на NR 4.1.x і 5.x, результат зафіксувати тут:

1. Форма event-об'єктів `onSend` (масив, `source.node`), `onReceive` (`destination.node`), `onComplete`
   (`node.node`, `msg`) і чи `onComplete` приходить для нод із двоаргументним обробником `input`.
2. Шлях підйому від ноди в subflow до tab (через `node._flow` чи інший внутрішній об'єкт): внутрішнє API, тож потрібен
   integration-тест на обох версіях NR у CI.
3. Чи `RED.log.addHandler` отримує повідомлення рівня `error` незалежно від налаштованого рівня логування, і чи
   містять вони `z`.
4. Ціна самого факту реєстрації `onSend` у роутері NR (повільніший шлях доставки) без нашої логіки: базова лінія для
   PRM-FLW-25.

**Результат Node-RED 5.0.10 / Node.js 26.13.1:** форми подій і subflow attribution перевірені інтеграційними тестами;
`onComplete` працює для одно- та двоаргументних input handlers, а `RED.log.addHandler` одержує помилки з `z`.
Локальний benchmark CI-параметрів проходить на Node-RED 4.1.15 і 5.0.7 після оптимізації hot path; це не замінює CI
на Node.js 22/24 і вимірювання навантаження на dev.

## 14. Узгоджені рішення

1. Дефолтний `NODE_TYPES` лишається `function,http request`; ноди Redkern додаються оператором у налаштування за
   потреби.
2. `RedkernFlowErrorRateHigh` використовує поріг 5% за 10 хвилин. Команда може змінити поріг у правилі для свого
   середовища.
3. Цільове розміщення flow-панелей — окремий рядок у production dashboard «Nodered | Runtime overview»; JSON у
   `observability/grafana-dashboard.json` лишається версіонованим джерелом панелей палітри.
