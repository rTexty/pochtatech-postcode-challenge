# Почта Премиум T3 · t3-ui-journeys-20261201-89c6aa9dd0c96deb

Установите Node.js 24.22.2. В этой папке выполните `npm start` и откройте http://127.0.0.1:7303/ecosystem/. Зависимости для запуска отсутствуют. Используются SQLite, синтетические данные и учебная оплата.

Проверки: `npm run migrate`, `npm test`, `GET /healthz`, `GET /readyz`, `GET /api/v2/meta/version`. Полный API — `openapi.yaml`. `npm run reset` пересоздаёт выбранную базу, используйте его на отдельной учебной копии.
