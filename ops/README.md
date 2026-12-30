# Local PostgreSQL cutover

The planned runtime is:

`Coworker browser -> existing dashboard GAS -> private Google RPC queue -> local worker -> loopback Next.js gateway -> portable PostgreSQL`

The PostgreSQL port is never exposed to the internet. The local worker polls the separately deployed HMAC-authenticated Google relay over outbound HTTPS and calls the gateway through `127.0.0.1`. The existing transactional Finalize logic remains the only writer for snapshots. The queue temporarily stores RPC request/results as private Drive JSON files (not Sheets); retrieved or expired jobs are moved to Drive trash, where recoverable copies may remain until trash is emptied or purged.

## One-time preparation

1. If Portable PostgreSQL is already installed and running on the company PC, do not run `initialize-portable-postgres.ps1` (that creates a separate data cluster). Use `bootstrap-local-postgres.ps1 -PostgresBin 'D:\Users\m.bashirirad\Desktop\pgsql\bin' -Port 55432 -Database advisor_kpi` to verify the existing server and create the target database only if it is absent. It prompts for the password and does not change existing databases. For a genuinely new installation only, use `initialize-portable-postgres.ps1` with an explicitly chosen data directory.
2. Copy the repository `.env.example` to `.env.local` and set `DATABASE_URL`, `ADMIN_PASSWORD`, `CRM_CONNECTOR_TOKEN`, and `DASHBOARD_RPC_TOKEN`.
3. Run `migrate-supabase-to-local-postgres.ps1` with the read-only Supabase connection URL and local connection URL. It creates a dump and a rollback backup before restoring.
4. Configure and validate the separate Google RPC relay before deploying it. It is an anonymous internet-reachable endpoint protected by a high-entropy HMAC secret. The dashboard's existing access setting is preserved separately; this account's existing dashboard is `ANYONE_ANONYMOUS`, not a Workspace-domain deployment.
5. Set `GAS_RELAY_URL` and `GAS_RELAY_SECRET` in local `.env.local`, and matching Script Properties in the relay and existing dashboard projects. The worker and gateway are started by `start-local-gateway.ps1`; the logon task is installed with `install-local-gateway-task.ps1` (current-user, limited privileges).
6. Verify GAS preflight and one read-only dashboard request end to end. Do not enable CRM Connector Scheduled Tasks until this check succeeds and the data cutover is accepted.

The migration script is source-preserving: it reads Supabase, backs up the current local database, restores only the public schema, and verifies essential tables and sync metadata.

## Current-user deployment and operation

The official Google `clasp` tool is installed under `%LOCALAPPDATA%\AdvisorKpiTools\clasp`; its OAuth credentials remain in the user's `.clasprc.json`, outside Git. `ops/apps-script-targets.json` records only project/deployment IDs and the existing access setting. No password or token belongs in it.

For routine dashboard publication, use `npm run gas:deploy` or `gas/deploy.ps1` on a clean committed `monthly-report-v1` checkout. This performs validation, backup, push, remote content verification and versioned update of the existing URL in one command. See [the deployment guide](../gas/DEPLOY.md). The lower-level `stage-google-project.cjs` and `apps-script.ps1` remain available for relay administration and rollback.

The one-time `--bootstrap` stage generates an owner-run `ownerSetupOnce` function from the ignored local environment. After its successful execution, stage again without `--bootstrap` and push before creating a version. This removes the temporary setup source; subsequent code releases do not require re-entering credentials in the browser.

`node ops/configure-google-runtime.cjs <Google-queue-exec-URL>` records the queue URL and discovers the existing portable PostgreSQL data directory without changing its data. `ops/start-local-gateway.ps1` runs a supervised local gateway and outbound worker. Its default port is 3010, bound to `127.0.0.1`; a loopback guard prevents duplicate supervisors. PostgreSQL is started with the existing data directory only if it is stopped.

`ops/install-local-gateway-task.ps1` registers a limited current-user logon task. If organizational Task Scheduler policy refuses registration, it creates a current-user Startup shortcut instead. Both paths need no administrator access. The workstation must remain powered on with the user logged in for live dashboard requests and CRM refreshes.

`node ops/verify-google-postgres.cjs` verifies private Drive permissions, unsigned-request rejection, local diagnostics, and a real signed Google queue request handled by the local worker. It prints only aggregate counts and sync metadata.

Connector endpoints must use `http://127.0.0.1:3010` on this workstation. `configure-connector-local-gateway.ps1` permits unencrypted HTTP only on loopback; external endpoints still require HTTPS. Open Leads runs Saturday–Thursday at 07:00, 09:00, 12:00 and 15:00; Activity runs at 07:30. The previous-month guard runs daily at 15:30 and contacts CRM only when its Persian-calendar rule permits it.

The previous-month report reader retries transient CRM page failures up to three
attempts. Calls are queried in consecutive exclusive-end daily windows; a window
that still times out is recursively split down to at most one hour. Stable CRM
activity IDs prevent duplicate calls across windows. Authentication and malformed
responses fail without publishing partial data. Task Scheduler retries failed
report runs up to three times, 15 minutes apart. For an authorized manual refresh,
run `connector/run-month-report.ps1 -Force`; it retains the global Connector mutex
and the existing atomic publication checks. Permanent CRM outages can still fail
the run; the last complete published report remains intact.

Completed monthly source reads and daily call windows are checkpointed locally for
six hours under ignored connector/runtime/month-report-checkpoints. Retries reuse
those windows with the same range/configuration, and successful publication clears
them. Only calls in configured business units are retained for related-lead lookup.
The authenticated local ingest route is /api/crm-month-report. Configure
DASHBOARD_MONTH_REPORT_API_URL explicitly when the updated API runs on a separate
local reader (this workstation: http://127.0.0.1:3012/api/crm-month-report).
The report checks endpoint availability before opening CRM. Child stdout/stderr
are recorded separately in connector/runtime/month-report-current.*.log.

## AML cases and attendance averages

The AML case tab reads queue items whose title contains any of the three configured
Persian AML phrases, joined to their incident and worker business unit. The connector
uses the current Admin roster to resolve CRM owner IDs and publishes one record per
case, retaining the latest matching queue entry. It reads all matching case history,
not just the last month. Incident creation time, queue entry time, incident state,
queue state and status reason remain separate fields. Closed AML counts include both resolved and canceled cases; open plus closed equals total. Read-time roster joins immediately exclude deleted
members; added members enter after the next CRM refresh.

Operational Activity recovery invokes `aml-sync.js` under the shared connector mutex,
including the 07:30 Activity run and later Open Leads recovery runs. For a manual run,
use `connector/run-aml.ps1`. `DASHBOARD_AML_API_URL` overrides the default local
`http://127.0.0.1:3012/api/crm-aml` endpoint. Case snapshots are staged and atomically
published only after row-count checks; failed/empty reads preserve the previous data.

The three attendance cards divide filtered totals by the sum of advisor attendance
divisors used in the table (at least one per returned advisor). With one advisor,
card and table averages agree. Lead-type filters include an explicit blank category;
period lead-type filters apply to leads and their linked opportunities/calls, while
tickets retain their independent scope. The open-lead default includes all types.

The AML landing table groups counts by advisor; it returns no case-level rows in
`view: summary`. Metric clicks request one advisor plus the selected state, with
all current filters retained. Global Excel exports include advisor summary and
cases; detail exports retain the clicked advisor/state. `dateFrom` / `dateTo`
accept valid Persian-calendar dates in Persian, Arabic or Latin digits. Bounds
are inclusive Tehran calendar dates on queue-entry time, independently of case
creation time. Invalid/reversed ranges are rejected before database reads.

AML summary filters now use the same revision-bound, memory-only interactive
snapshot as the period tabs. The extra AML facts contain grouped case counts by
owner, queue, state/reason, category and Tehran queue-entry day; they contain no
case IDs, national IDs, customer titles or descriptions. Case drilldowns and Excel
case rows still use the server. AML sync metadata and Admin revisions invalidate
this snapshot, and the shared 90-second heartbeat limit prevents stale local reads.
