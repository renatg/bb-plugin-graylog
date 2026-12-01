# bb-plugin-graylog

Плагин [BB](https://getbb.app/): страница **Graylog** в левой навигации — поиск трейсов в Jaeger
и логов в Graylog через MCP, подробный просмотр логов и диалог с агентом о найденном.

## Возможности

- **Окружение** (общее для Jaeger и Graylog): инстансы из MCP graylog + `stage`
  (instance `hotfix`, свой стрим).
- **Jaeger**: Service → Operation → Lookback (5 минут … 7 дней), «только с ошибками»;
  клик по трейсу подставляет TraceId, ссылка открывает трейс в Jaeger UI.
- **Поиск** (без анализа):
  - по TraceId — `TraceId:"<id>"`: для трейса из Jaeger в окне вокруг его времени
    (−5 мин … конец + 30 мин), для введённого вручную — за 7 дней; до 1000 сообщений страницами,
    ошибки считаются по всем найденным. Повторные поиски идут по зафиксированному окну;
  - по описанию («логи с ошибками за последний час», «вчера с 14 до 15») — короткий скрытый
    служебный тред агента переводит фразу в запрос Graylog (относительный интервал или
    абсолютные from/to) и удаляется; логи ищет сам плагин (до 1000 свежих). Готовый запрос
    Graylog (`LogLevel:Error AND …`) или TraceId в поле промта берутся без агента, переводы
    одинаковых фраз кешируются на 10 минут.
- **Логи**: сводка (ошибки, предупреждения, сервисы, длительность), уровень и сервис цветом,
  смещение от начала, HTTP-метки (метод, путь, статус, время), тело запроса/ответа
  (JSON с отступами), атрибуты, исключение, SpanId/EventId.
- **Продолжить с агентом**: первый вопрос создаёт скрытый тред с найденными логами,
  дальше — встроенный чат в окне плагина.
- **История поисков**: группы по окружениям, фильтр, удаление; записи лежат в `bb.storage.kv`,
  найденные логи — 7 дней в SQLite плагина. Открытие записи не обращается к Graylog, это делает
  кнопка «Обновить».

## Требования

- MCP graylog, настроенный у Claude Code: `~/.claude.json` → `mcpServers.graylog`
  (stdio). Плагин запускает его сам; токены остаются в этом файле, плагин их не хранит.
- Доступ к MCP Jaeger окружений (`https://jaeger-query…/api/ai/mcp/`, адреса в `lib/jaeger.ts`).
- Провайдер для агента. По умолчанию — opencode, модель On-Prem
  (`acp-opencode` / `finbeat/qwen3.8-27b-fp8`); меняется в настройках или в форме.

## Установка

Из GitHub (приватный репозиторий — нужен ваш git-доступ):

```
bb plugin install git:https://github.com/renatg/bb-plugin-graylog.git
bb plugin update graylog          # подтянуть новую версию
```

Конкретная версия: `git:https://github.com/renatg/bb-plugin-graylog.git@^0.1`
(по тегам `vX.Y.Z`).

## Настройки

`bb plugin config graylog`:

| Ключ | Назначение |
|---|---|
| `claudeConfigPath` | файл с `mcpServers` (пусто — `~/.claude.json`) |
| `mcpServerName` | имя MCP-сервера Graylog (по умолчанию `graylog`) |
| `jaegerMcpUrls` | JSON `{"dev": "https://…/api/ai/mcp/"}` — переопределение адресов Jaeger |
| `defaultProviderId`, `defaultModel`, `defaultReasoningLevel` | модель агента по умолчанию; пустой провайдер — модель BB |
| `defaultHostId` | ID машины BB (`bb machine list`), выбранной до первого выбора в форме поиска. Пусто — всё работает на сервере плагина. Выбранная в форме машина запоминается |

## Устройство

- `server.ts` — MCP-клиенты (graylog по stdio, Jaeger по HTTP) и RPC:
  `instances`, `search`, `defaults`, `jaeger*`, `runSearch`, `sessions`, `session`, `refreshSession`,
  `archiveSession`, `clearSessions`, `askAgent`.
- `lib/graylog.ts` — окружения и стримы, разбор `search_messages` (атрибуты, тела, HTTP),
  промты агенту и перевод описания в запрос.
- `lib/jaeger.ts` — окружения Jaeger, интервалы, разбор ответов MCP jaeger.
- `lib/logview.ts` — уровни, сервисы, сводка, тела, статусы, группировка истории.
- `app.tsx` — страница (`navPanel`): история, форма поиска, просмотр логов, чат.

## Разработка

```
npm install
npm run typecheck
npm test
bb plugin install .
bb plugin dev
```
