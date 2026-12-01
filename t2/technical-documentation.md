# Баланс · local demonstration for 8f21f0e3

Extract Balans-G7.5-8f21f0e3-source.zip into an empty directory. Use Node 22.13.1 with bundled npm. All staff, documents, photos, tariffs, measured values and savings in this exercise are synthetic. No installation or network account is required.

```sh
export BALANCE_DB="$(mktemp -d)/balans.sqlite"
export BALANCE_HOST=127.0.0.1 BALANCE_PORT=0
npm start
```

Open the printed loopback URL. Preserve the DB path to resume after stopping the server. Run `npm test` in the extraction for 132 packaged tests. For a new seed, stop the service and use `npm run reset` only on the disposable demonstration database. The historical G6 suite had 122 tests.

## Five-minute demonstration

1. Choose **Сотрудник отделения** (employee-n), then **Открыть рабочее место**. In **Сегодня**, select the gas meter at N-03. Preview 10 m³ at ₽7/m³ and verify ₽70 before recording. Use the on-screen confirmation and retain its operation ID. Reopen the same branch and compare the reading history.
2. Sign in as poster-n (**Финансы · проведение**). In finance, open P1’s approved reversal and post once. The dated electricity calculation is 40 kWh × ₽5.25 + 60 × ₽6.10 = ₽576 against ₽610 billed. The signed 75% postal share is ₽25.50. A −₽10.50 reversal leaves ₽15 and a ₽4 check leaves ₽11 net. A repeat with the same operation does not post a second row.
3. Open the four-account packet. Nine rows, four accounts and separate payers reconcile to ₽77.50 settled minus ₽10 costs, including the single shared ₽6 check, giving ₽67.50. The separate ₽100 synthetic tariff rider remains conditional. The regional F1 export filters payer post, P1 and the UTC posting day 5 December, with exclusive upper bound 6 December. F1 and F2 preserve the November invoice period and each authenticated report revision. Open [the signed example](settlement-example-G7.5-8f21f0e3/README.md) to compare CSV, XLSX, scope and IDs.
4. The preparer, checker and poster are distinct fixture roles. An IT administrator (it-n) may grant and revoke a bounded North permission on a fresh .2 database. The auditor (security-n) reads the create/revoke trail separately. A foreign employee cannot read the signed regional report. The deterministic cause analysis can return insufficient evidence. Restarting the server retains recorded operations.

## Startup and compatibility

A conclusive anonymous 401 opens the ordinary role selector. With the main module active, a rejected initial session request displays **Не удалось проверить локальную сессию**. Restore connectivity and choose **Повторить проверку сессии** to return to the requested workspace without submitting credentials again. While the main request is pending, **Проверяется локальная сессия** shows the requested deep link. After five seconds the same view offers retry. Use Tab then Enter on **Повторить проверку сессии**. In the signed-in example, /branches/N-03?tab=meters returns to N-03. A late reply to the first request leaves the newer result intact.

When the main module itself fails to load, use the separate emergency desk if the browser can run the recovery script. Its limited roles can preview and submit a reading. **Сохранённые показания** is server-backed and recovers the same reading, operator and operation after a full reload. On a 390 px phone viewport the history table scrolls inside its container. Scroll the table to the operation column. A second, different value for the same live timestamp is refused in Russian, explains where to check the saved reading and advises against retrying the same submission. Use the normal workspace for a replacement. A browser with JavaScript disabled displays the static instructions. The emergency and normal workspaces use the signed-in actor’s actual permissions.

A supported .1 database preserves an existing employee reading of 1,111 m³ and its audit history. The new heat fixtures at ₽4,000 and ₽3,000, and new scoped grant defaults, apply to a newly initialized .2 DB. Existing .1 and already-initialized .2 examples retain their documented scope. Compare the actual seeded row and dated contract before reporting coverage. The historical G3 archive/reserve and live F1/F2 use different datasets and denominators. Field energy savings, real labor and production rollout remain unmeasured.

The canonical source ZIP has SHA-256 73af3ec285670699f2349dd4f29dcb33e47c91f74f438ff854628748e58008b8. Keep the signed example folder beside this guide. Documented local links and all four export files have been verified in that directory.
