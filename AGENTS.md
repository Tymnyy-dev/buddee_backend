# Стиль TypeScript

Если для нового кода можно выбрать JavaScript или TypeScript, выбирай TypeScript.

При написании и изменении TypeScript-кода в этом репозитории следуй [Google TypeScript Style Guide](https://google.github.io/styleguide/tsguide.html).

## Документация мобильного API

В том же изменении обновляй [справочник мобильного API](docs/mobile-api.md) при добавлении, изменении или удалении эндпоинта, доступного мобильному приложению. Поддерживай в актуальном состоянии адреса, методы, требования к авторизации, параметры и их обязательность, форматы ответов, а также команды и события WebSocket.

## Развёртывание бэкенда

1. Подключись по SSH к `root@tymnyy.tw1.ru`. Рабочий каталог Docker Compose находится в `/opt/buddee/buddee_backend`. Создай временный каталог командой `mktemp -d /opt/buddee/buddee-backend-deploy.XXXXXXXX` и перенеси туда файлы выбранной ревизии через `git archive <ревизия> .dockerignore .env.example Dockerfile compose.yaml package.json package-lock.json tsconfig.json src vosk-service`.
2. Во временном каталоге выполни `docker compose --env-file /opt/buddee/buddee_backend/.env -f compose.yaml -p buddee_backend_stage build backend`. Перед переключением сохрани текущие файлы сборки в отдельном подкаталоге `/opt/buddee/backups` и присвой образу работающего контейнера тег для отката. Сохрани серверные `.env` и `compose.override.yaml` в рабочем каталоге.
3. Перенеси файлы новой ревизии в рабочий каталог. Синхронизируй `src/` через `rsync -a --delete` внутри этого подкаталога, чтобы удалить файлы, исключённые из новой ревизии. Присвой образу `buddee_backend_stage-backend:latest` тег `buddee_backend-backend:latest` и из рабочего каталога выполни `docker compose up -d --no-build --no-deps backend`.
4. Проверь состояние через `docker compose ps backend` и ответ `{"status":"ok"}` от `http://127.0.0.1:8080/api/health` и `https://tymnyy.tw1.ru/api/health`. При сбое посмотри `docker compose logs --tail=100 backend`, восстанови предыдущие файлы и тег образа, затем выполни `docker compose up -d --no-build --no-deps --force-recreate backend` и повтори проверку.
5. После успешной проверки удали временные каталоги сборок, сверив их пути с рабочими каталогами и точками монтирования контейнеров через `docker inspect`. Архивы для отката храни в `/opt/buddee/backups`. Сохрани рабочие каталоги бэкенда и симулятора, модели, дампы и данные PostgreSQL.
