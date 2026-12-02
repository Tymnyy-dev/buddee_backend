# API мобильного приложения

Пути указаны относительно адреса бэкенда. Для локального запуска по умолчанию используются `http://127.0.0.1:8080` и `ws://127.0.0.1:8080`. При подключении через TLS используйте HTTPS и WSS. В справочник входят общедоступные маршруты и маршруты с авторизацией водителя. Административные маршруты панели требуют отдельных учётных данных.

| Адрес | Метод | Параметры | Формат ответа |
| --- | --- | --- | --- |
| `/api/health` | GET | Нет | HTTP 200, JSON `{"status":"ok"}` |
| `/api/pricing/recommendation` | POST | Обязательные заголовки `Authorization: Bearer <token>` и `Content-Type: application/json`. Обязательное тело JSON с `orderId` и `createdAt`, остальные поля описаны [ниже](#рекомендация-цены). | HTTP 200, JSON с расчётом, либо [ошибка HTTP](#ответ-рекомендации) |
| `/ws` | GET с WebSocket Upgrade | Для водителя обязателен `Authorization: Bearer <token>`. Пассажир подключается без заголовка. | HTTP 101 и текстовые JSON-сообщения [протокола заказов](#заказы-и-смена-водителя). При переданном недействительном токене HTTP 401 с пустым телом. |
| `/ws/shift` | GET с WebSocket Upgrade | Для нативного подключения без `Origin` обязателен Bearer-токен водителя. Для подключения с `Origin` он должен быть в списке `DRIVEE_ALLOWED_ORIGINS`. Отдельные команды требуют токен и при разрешённом `Origin`. | HTTP 101 и текстовые JSON-сообщения [протокола помощника](#помощник-водителя). При отказе в подключении HTTP 403 с пустым телом. |

Параметры пути и строки запроса для этих маршрутов отсутствуют. Для WebSocket используйте указанный путь без строки запроса. На обоих соединениях сервер отправляет Ping каждые 30 секунд и ожидает Pong. Максимальный размер сообщения на `/ws` составляет 8 КиБ, на `/ws/shift` — 256 КиБ.

## Рекомендация цены

Сервер также принимает токен панели. Максимальный размер тела запроса составляет 16 КиБ. У необязательных полей допускается `null`.

| Поле тела JSON | Обязательность | Тип и ограничения |
| --- | --- | --- |
| `orderId` | Да | Непустая строка до 128 символов без управляющих символов U+0000–U+001F |
| `createdAt` | Да | UTC в каноническом формате ISO 8601 с миллисекундами и `Z`, например `2025-12-15T12:00:00.000Z`. Дата с 1970 года. |
| `routeDistanceKm` | Нет | Число больше 0 и до 2000 км |
| `routeDurationMinutes` | Нет | Число больше 0 и до 2880 минут |
| `pickupDistanceKm` | Нет | Число от 0 до 2000 км |
| `pickupDurationMinutes` | Нет | Число от 0 до 2880 минут. При нулевой дистанции подачи без указанной длительности используется 0. |
| `passengerPrice` | Нет | Число больше 0 и до 2 147 483 647 рублей |
| `originZone`, `destinationZone`, `driverZone` | Нет | Непустые строки до 32 символов без управляющих символов U+0000–U+001F |
| `economics` | Нет | Объект с настройками водителя |

Экономика применяется, если заданы все четыре поля `commissionRate` (доля от 0 включительно до 1 исключительно), `costPerKm` (0–1 000 000 руб./км), `targetHourlyIncome` (0–10 000 000 руб./ч) и `additionalCosts` (0–10 000 000 руб.). При неполном наборе расчёт использует отсутствие настроек экономики. Необязательный `roundingStep` принимает число от 1 до 1 000 000 рублей, по умолчанию используется шаг из конфигурации (10 рублей в стандартной конфигурации).

### Ответ рекомендации

HTTP 200 возвращает объект с `orderId`, `status`, `algorithmVersion`, `configVersion`, `historyRevision`, `historyCutoff` и объектами `pricing`, `economics`, `destination`, `competition`, `analytics`. В `pricing` входят `passengerPrice`, `marketPrice`, `breakEvenPrice`, `minimumTargetPrice`, `recommendedPrice`, `competitivePrice`, `balancedPrice`, `premiumPrice` и `priceDifference` в рублях или `null`. При недостатке данных сервер сохраняет HTTP 200, а недоступные оценки возвращает как `null`. Описание разделов ответа приведено в [документации расчёта цены](pricing.md#api).

| HTTP | Тело ответа |
| --- | --- |
| 400 | JSON `{"code":"invalid_pricing_request","message":"…"}` |
| 401 | Пустое, с заголовком `WWW-Authenticate: Bearer` |
| 413 | JSON `{"code":"payload_too_large"}` |
| 415 | JSON `{"code":"expected_json"}` |
| 500 | Пустое |

## Заказы и смена водителя

Каждая команда на `/ws` содержит обязательные строковые `type` и `requestId` (1–80 символов). Дополнительные поля передаются в том же объекте. В таблице перечислены поля, обязательные для команды, с явными исключениями. `orderId` — UUID, цены — целые числа от 1 до 2 147 483 647 рублей.

| `type` | Кто отправляет | Дополнительные поля | Поля успешного `ack` |
| --- | --- | --- | --- |
| `orders.list` | Пассажир или водитель | Нет | `orders` |
| `shift.status` | Водитель | Нет | `active` (boolean) |
| `shift.start` | Водитель | Нет | `active: true` |
| `shift.end` | Водитель | Нет | `active: false` |
| `order.create` | Пассажир | `pickup`, `destination` (строки от 1 до 300 символов после обрезки пробелов), `price`. Необязательное `replayAt`. | `orderId` |
| `order.respond` | Водитель на смене или исторический водитель | `orderId`, `decision` (`accept`, `counter` или `decline`), `price` только при `counter`. Необязательное `replayAt` для исторического водителя. | `orderId` |
| `order.select` | Пассажир, создавший заказ | `orderId`, `driverId` (строка до 80 символов), `price` из выбранного отклика | `orderId` |
| `order.cancel` | Пассажир, создавший заказ | `orderId` открытого заказа или заказа, назначенного историческому водителю | `orderId` |
| `order.complete` | Назначенный водитель | `orderId` назначенного заказа | `orderId` |

`replayAt` задаёт время исторического события в UTC ISO 8601 с миллисекундами и `Z`. Повтор `order.create` с теми же параметрами и `requestId` в той же пассажирской сессии возвращает прежний `orderId`. После переподключения создаётся новая пассажирская сессия.

Каждый успешный ответ содержит `type: "ack"`, `requestId` и поля из таблицы. Ошибка содержит `type: "error"`, `code`, `message` и `requestId`, если сервер прочитал конверт команды. При открытии сервер отправляет `session.ready` с объектом `actor` (`id`, `role`, у исторического водителя также `historical: true`), затем `orders.snapshot` с массивом `orders`. После изменений сервер отправляет обновлённый снимок.

Элемент `orders` в снимке и в ответе на `orders.list` содержит `id`, `pickup`, `destination`, `offeredPrice`, `status` (`open`, `assigned`, `cancelled`, `completed`), `driverId` и `finalPrice` (могут быть `null`), `createdAt` (ISO 8601), `replayed` (boolean) и массив `responses`. Каждый отклик содержит `driverId`, `decision`, `price` (число или `null`), `updatedAt` (ISO 8601) и `replayed` (boolean).

## Помощник водителя

На `/ws/shift` все текстовые команды содержат обязательные строковые `type`, `event_id` (непустой, до 128 символов) и `ts` (виртуальное время в формате `YYYY-MM-DD HH:mm:ss`). В таблице перечислены поля объекта `payload`. Поля обязательны, если не указано иное. Для команд с пустым объектом передавайте `payload: {}`. Текстовые ответы на команды обычно содержат `type`, `reply_to_event_id`, `ts` и `payload`. При ошибке конверт содержит `type: "error"`, `payload: {code, message}` и `reply_to_event_id`, если ID считан. Поле `ts` в ответе с ошибкой может отсутствовать.

| `type` | Поля `payload` и условия | Ответ |
| --- | --- | --- |
| `shift_start` | `shift_id`, `driver_id` (положительные безопасные целые), `filters`, `passenger_in_car` (boolean), необязательное `economics` по схеме расчёта цены | При успехе сообщений нет |
| `shift_end` | Пустой объект. Требуется `shift_start`. | При успехе сообщений нет |
| `feed_update` | `orders` (до 500 заказов с уникальными ID). Требуется `shift_start`. | Ноль или несколько `assistant_message` и `orders_skipped` |
| `notification` | `order_id`, `pickup_m`, `price` (целые рубли или `null`), `ttl_s` (целое 1–3600), `order` (объект с деталями или `null` для поиска в ленте). Требуется `shift_start`. | Ноль или несколько `assistant_message` и `orders_skipped` |
| `notification_expired` | `order_id`. Требуется `shift_start`. | При успехе сообщений нет |
| `driver_state_changed` | `filters`, `passenger_in_car` (boolean). Требуется `shift_start`. | При успехе сообщений нет |
| `driver_utterance` | `text` (непустая строка до 500 символов), необязательное `time_zone` (строка часового пояса для языкового режима). В обычном режиме требуется `shift_start`. | `assistant_message`, при необходимости `state_sync` или `orders_skipped`. При вызове инструмента в языковом режиме также `llm_tool_result` и `llm_selected_tool`. Текст итогового `assistant_message` совпадает с `llm_tool_result.payload.message`. Повторный `event_id` может остаться без ответа. |
| `buddee_orders` | `driver_zone` (положительное безопасное целое), токен водителя | `buddee_orders` с `payload: {status, orders}` при `status: "ok"` или с `payload: {status: "unauthorized"}` |
| `buddee_accept` | `order_id` (UUID), необязательные `offer_id` (UUID) и `price` (целые рубли от 1 до 2 147 483 647). При отсутствии `price` берётся цена пассажира. Требуются токен обычного водителя, активная смена и текущее предложение для нового отклика. | `buddee_accept` с `payload: {status}`, например `ok`, `invalid_order`, `unauthorized` или `order_unavailable` |
| `buddee_hide` | `order_id` (UUID), необязательное `offer_id` (UUID), токен обычного водителя | `buddee_hide` с `payload: {status}` (`ok`, `invalid_order`, `order_unavailable` или `unauthorized`) |
| `buddee_hide_many` | `offers` (от 1 до 1000 объектов с обязательными `order_id` и `offer_id` формата UUID), токен обычного водителя | `buddee_hide_many` с `payload: {status}` (`ok`, `invalid_order` или `unauthorized`) |
| `llm_tools_list` | Полей нет, `payload` можно опустить | `llm_tools` с `payload: {tools}`. Каждый элемент содержит `name`, `description` и JSON Schema `parameters` с допустимыми и обязательными аргументами. |
| `llm_tool_call` | `name` (имя инструмента до 64 символов), `arguments` (объект по его схеме, `{}` для вызова без аргументов). Требования к токену и состоянию смены зависят от инструмента. | `llm_tool_result` с `payload: {name, status, data, message}`. Форма `data` зависит от инструмента, при отсутствии данных возвращается `null`. Обязательное поле `message` содержит краткий итог на русском. Управляющая команда может дополнительно вернуть `state_sync`. |
| `audio_start`, `audio_end`, `audio_cancel` | Полей нет, `payload` можно опустить | `error` с `payload.code: "audio_unsupported"`. После отправки ошибки некоторые последующие аудиособытия пропускаются. |

Пример `payload` успешного ответа на `start_shift`.

```json
{"name":"start_shift","status":"ok","data":{"active":true},"message":"Смена начата."}
```

Пример ответа при отсутствии данных для прогноза.

```json
{"name":"get_demand_forecast","status":"insufficient_data","data":null,"message":"Для ответа пока недостаточно данных."}
```

### Структуры сообщений помощника

- `filters` содержит обязательные `min_price` (рубли) и `max_pickup_m` (метры), каждое — целое от 0 до 2 147 483 647 или `null`. Также обязателен `excluded_zones` — массив до 100 неотрицательных безопасных целых.
- Заказ в `feed_update.orders` содержит обязательные `order_id` (положительное безопасное целое), `pickup_m` (метры), `to_zone` (неотрицательное безопасное целое или `null`), `trip_distance_m` (метры), `trip_duration_s` (секунды) и `passenger_price` (рубли). Метры, секунды и рубли — целые от 0 до 2 147 483 647. Для трёх последних полей допустим `null`. Необязательные `pickup_duration_s` (целое от 0 до 172 800) и `created_ts` (формат `ts`) также допускают `null`.
- В `notification` значения `order_id`, `pickup_m` и `price` из внешнего `payload` заменяют соответствующие поля заказа. У вложенного `order` можно опустить `to_zone`, `trip_distance_m` и `trip_duration_s`, тогда они считаются неизвестными.
- `assistant_message.payload` содержит `action`, `order_id`, `bid`, `text`, `speak`, `has_audio: false` и `audio_mime: null`. При отсутствии заказа или ставки `order_id` или `bid` равны `null`. `orders_skipped.payload` содержит массив `items` из объектов `{order_id, reason}`.
- `state_sync.payload` зависит от действия. Для текстовой команды это, например, `{filters}` или `{driver_decision: {order_id, decision, bid}}`, где `decision` принимает `bid`, `accept` или `skip`. `llm_selected_tool.payload` содержит `name` и `arguments`.
- `buddee_orders.payload.orders` содержит объекты с полями `id`, `pickup`, `destination`, `offeredPrice`, `finalPrice`, `respondedPrice`, `assignedToDriver`, `status`, `bidResult` (`received`, `not_received` или `null`), `createdAt`, `replayed`, `distanceKm`, `offerId`. Дополнительные поля расчёта — `estimate` (всегда `null`), `profitability`, `tripDistanceKm`, `tripDistanceEstimated`, `recommendedBidRub`, `marketMedianRub`, `bidRangeRub` (объект `{p25, p75}` или `null`), `pricingPending` (boolean). Недоступные цены, расстояния, идентификатор предложения и оценки могут быть `null`. При `pricingPending: true` результат расчёта может появиться в следующем запросе ленты.
