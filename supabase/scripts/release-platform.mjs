import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { SCRIPT_DIR } from "./dispatch-common.mjs";

const appDir = resolve(SCRIPT_DIR, "../..");
const projectRef = "sffgznknlmqxtikkyhwu";
const migrationsDir = join(appDir, "supabase/migrations");
const functionsDir = join(appDir, "supabase/functions");
const ledger = "mysti_release_private.applied_migrations";
const legacyCutoff = "20261206180538";
const manuallyAppliedChecks = [
  {
    file: "20261218150000_recipient_review.sql",
    check: `to_regprocedure('public.mysti_hold_new_recipient(text,text)') is not null
      and to_regprocedure('public.mysti_known_recipient(text)') is not null
      and (select count(*) from pg_trigger
        where tgrelid in ('public.orders'::regclass, 'public.agent_orders'::regclass,
          'public.mysti_store_orders'::regclass, 'public.mysti_partner_orders'::regclass)
        and tgname in ('recipient_review','recipient_approved')
        and tgfoid = to_regprocedure('mysti_order_private.recipient_review()')) = 8`,
  },
  {
    file: "20261219090000_storefront_pending_display.sql",
    check: `exists (select 1 from pg_proc
      where oid = to_regprocedure('public.mysti_store_lookup_orders(text,text,text,boolean)')
      and prosrc like '%o.new_number then ''queued''%'
      and prosrc like '%else ''pending''%')`,
  },
  {
    file: "20261208002216_storefront_commission_and_profit.sql",
    check: "to_regprocedure('mysti_store_private.order_failed(text,text,text)') is not null and to_regprocedure('public.mysti_store_profit_insights()') is not null",
  },
  {
    file: "20261208002217_schedule_bulk_order_status.sql",
    check: "to_regclass('mysti_order_private.status_jobs') is not null and to_regprocedure('public.mysti_schedule_order_status(text,jsonb,integer)') is not null",
  },
  {
    file: "20261208003307_order_status_display_settings.sql",
    check: "to_regclass('public.mysti_order_status_display') is not null and to_regprocedure('public.mysti_save_order_status_display(jsonb)') is not null",
  },
  {
    file: "20261208005456_storefront_payment_charge.sql",
    check: "to_regprocedure('public.mysti_store_checkout_charge_bps()') is not null",
  },
  {
    file: "20261209135514_payment_recovery_and_daily_profit.sql",
    check: `
      to_regclass('public.mysti_payment_recovery') is not null
      and to_regprocedure('public.mysti_confirm_wallet_topup(text,uuid,uuid,text,jsonb)') is not null
      and 2 = (
        select count(*) from pg_trigger
        where tgname = 'mysti_consume_order_payment' and tgenabled <> 'D'
          and tgrelid in ('public.orders'::regclass, 'public.agent_orders'::regclass)
      )`,
  },
  {
    file: "20261209135826_admin_daily_profit.sql",
    check: `
      to_regclass('mysti_reporting_private.daily_profit') is not null
      and to_regprocedure('public.mysti_admin_daily_profit(integer,date)') is not null`,
  },
];

function cli(args, capture = false) {
  const result = spawnSync("supabase", args, {
    cwd: appDir,
    encoding: "utf8",
    stdio: capture ? ["inherit", "pipe", "inherit"] : "inherit",
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`Supabase ${args[0]} ${args[1]} exited with status ${result.status ?? result.signal}.`);
  }
  return result.stdout;
}

function targetFlags(command, help) {
  if (/^\s+--remote\[/m.test(help)) return [`--remote=${projectRef}`];
  if (/^\s+--project-ref\s/m.test(help)) {
    const linked = command === "db query" && /^\s+--linked\s/m.test(help) ? ["--linked"] : [];
    return [...linked, "--project-ref", projectRef];
  }
  throw new Error(`Supabase ${command} does not expose a supported project targeting flag.`);
}

function queryRows(sql, queryTarget, readOnlyFlags) {
  const output = cli(["db", "query", ...queryTarget, ...readOnlyFlags, "--output", "json", sql], true);
  const result = JSON.parse(output);
  const rows = Array.isArray(result) ? result : result.rows;
  if (!Array.isArray(rows)) throw new Error("Could not read the release check result.");
  return rows;
}

function executeSql(sql, queryTarget) {
  const dir = mkdtempSync(join(tmpdir(), "mysti-release-"));
  try {
    const file = join(dir, "release.sql");
    writeFileSync(file, sql);
    cli(["db", "query", ...queryTarget, "--yes", "--file", file]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const migrationVersion = (file) => file.match(/^\d+(?:_\d+)?(?=_)/)?.[0].replaceAll("_", "");
const quote = (value) => `'${value.replaceAll("'", "''")}'`;

function migrationSql(file) {
  let body = readFileSync(join(migrationsDir, file), "utf8").trim();
  const transaction = /^begin\s*;([\s\S]*)\bcommit\s*;$/i.exec(body);
  if (transaction) body = transaction[1];
  if (/^\s*(?:begin|start\s+transaction|commit|end\s+transaction|rollback)\s*;/im.test(body)) {
    throw new Error(`${file} contains transaction controls that the release cannot wrap safely.`);
  }
  return `begin;
select pg_advisory_xact_lock(487360, 1);
insert into ${ledger} (filename) values (${quote(file)});
${body}
commit;`;
}

try {
  const flags = process.argv.slice(2);
  const sqlOnly = flags.includes("--sql-only");
  if (flags.some(flag => !["--plan", "--sql-only", "--baseline-legacy"].includes(flag)) ||
      (sqlOnly && flags.includes("--baseline-legacy"))) {
    throw new Error("Use --plan to preview. Legacy baselining is unavailable in SQL-only mode.");
  }
  const planOnly = flags.includes("--plan");
  const files = readdirSync(migrationsDir).filter(file => file.endsWith(".sql")).sort();
  if (files.some(file => !migrationVersion(file))) throw new Error("Found a SQL migration without a numeric version.");
  const functions = sqlOnly ? [] : readdirSync(functionsDir, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && !entry.name.startsWith("_") &&
      existsSync(join(functionsDir, entry.name, "index.ts")))
    .map(entry => entry.name).sort();
  if ((!sqlOnly && !functions.length) || functions.some(name => !/^[a-z0-9][a-z0-9-]*$/.test(name) || name.endsWith("-test"))) {
    throw new Error("Could not safely identify the production function folders.");
  }

  const queryHelp = cli(["db", "query", "--help"], true);
  const queryTarget = targetFlags("db query", queryHelp);
  const readOnlyFlags = /^\s+--read-only\s/m.test(queryHelp) ? ["--read-only"] : [];
  const rows = sql => queryRows(sql, queryTarget, readOnlyFlags);
  const [state] = rows(`select to_regclass('${ledger}') is not null as has_ledger,
    to_regclass('supabase_migrations.schema_migrations') is not null as has_supabase_history`);
  const recorded = new Set(state.has_ledger ? rows(`select filename from ${ledger}`).map(row => row.filename) : []);
  const versions = new Set(state.has_supabase_history
    ? rows("select version from supabase_migrations.schema_migrations").map(row => row.version)
    : []);
  const versionCounts = new Map();
  for (const file of files) {
    const version = migrationVersion(file);
    versionCounts.set(version, (versionCounts.get(version) ?? 0) + 1);
  }
  const adopted = new Set(files.filter(file => {
    const version = migrationVersion(file);
    return !recorded.has(file) && versions.has(version) && versionCounts.get(version) === 1;
  }));
  const checks = manuallyAppliedChecks.filter(({ file }) =>
    files.includes(file) && !recorded.has(file) && !adopted.has(file));
  if (checks.length) {
    const [results] = rows(`select ${checks.map(({ check }, i) => `(${check}) as ready_${i}`).join(", ")}`);
    checks.forEach(({ file }, i) => {
      if (results[`ready_${i}`] === true) adopted.add(file);
    });
  }
  const legacy = files.filter(file => file.slice(0, 14) <= legacyCutoff && !recorded.has(file) && !adopted.has(file));
  const baseline = flags.includes("--baseline-legacy");
  if (baseline) legacy.forEach(file => adopted.add(file));
  const pending = files.filter(file => !recorded.has(file) && !adopted.has(file) && !legacy.includes(file));
  console.log(`SQL: ${recorded.size} recorded, ${adopted.size} to record as applied, ${pending.length} pending.`);
  pending.forEach(file => console.log(`  Apply ${file}`));
  if (!sqlOnly) console.log(`Production Edge Functions: ${functions.length}`);
  if (sqlOnly && pending.some(file => file.slice(0, 14) < "20261219090000")) {
    throw new Error("Unverified historical migration detected. No SQL applied.");
  }
  if (legacy.length && !baseline) {
    const message = `${legacy.length} legacy SQL files through ${legacyCutoff} have no reliable history. Review them before using --baseline-legacy.`;
    if (!planOnly) throw new Error(message);
    console.log(message);
  }
  if (planOnly) process.exit(0);

  const deployTarget = sqlOnly ? [] : targetFlags("functions deploy", cli(["functions", "deploy", "--help"], true));
  const sqlToApply = pending.map(file => ({ file, sql: migrationSql(file) }));
  if (!state.has_ledger || adopted.size) {
    executeSql(`begin;
create schema if not exists mysti_release_private;
revoke all on schema mysti_release_private from public, anon, authenticated;
create table if not exists ${ledger} (filename text primary key, recorded_at timestamptz not null default now());
${adopted.size ? `insert into ${ledger} (filename) values ${[...adopted].map(file => `(${quote(file)})`).join(", ")} on conflict do nothing;` : ""}
commit;`, queryTarget);
  }
  for (const { file, sql } of sqlToApply) {
    console.log(`Applying ${file}`);
    executeSql(sql, queryTarget);
    if (!rows(`select filename from ${ledger} where filename = ${quote(file)}`).length) {
      throw new Error(`Could not verify ${file} after applying it.`);
    }
  }
  if (sqlOnly) {
    console.log("Database migrations are up to date.");
    process.exit(0);
  }
  if (files.includes("20261209135826_admin_daily_profit.sql") &&
    rows("select exists (select 1 from cron.job where jobname = 'mysti-daily-profit' and active) as ready")[0]?.ready !== true) {
    throw new Error("The daily profit cron job is missing or inactive.");
  }

  const verifiesOwnCredentials = new Set(["partner-api", "edge-monitor"]);
  for (const group of [functions.filter(name => !verifiesOwnCredentials.has(name)),
    functions.filter(name => verifiesOwnCredentials.has(name))]) {
    if (!group.length) continue;
    const auth = verifiesOwnCredentials.has(group[0]) ? ["--no-verify-jwt"] : [];
    cli(["functions", "deploy", ...group, ...deployTarget, ...auth, "--use-api", "--yes"]);
  }
  console.log("Pending SQL and all production Edge Functions deployed.");
} catch (error) {
  console.error(`Platform release stopped. ${error.message}`);
  process.exitCode = 1;
}
