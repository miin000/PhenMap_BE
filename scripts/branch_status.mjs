import pg from "pg";

const blockedBranches = new Set(["main", "master", "prod", "production"]);
const branch = process.env.MIGRATION_TARGET_BRANCH?.trim();
const configuredBranch = process.env.NEON_BRANCH?.trim();
if (!branch || !configuredBranch || branch !== configuredBranch) {
  throw new Error("MIGRATION_TARGET_BRANCH must be set and match NEON_BRANCH.");
}
if (blockedBranches.has(branch.toLowerCase())) {
  throw new Error("Refusing to inspect a protected branch.");
}

const rawUrl = process.env.DATABASE_URL_UNPOOLED;
if (!rawUrl) throw new Error("DATABASE_URL_UNPOOLED is required.");
let url;
try {
  url = new URL(rawUrl);
} catch {
  throw new Error("DATABASE_URL_UNPOOLED is not a valid PostgreSQL URL.");
}
const host = url.hostname.toLowerCase();
if (host.includes("-pooler")) throw new Error("Direct endpoint guard failed: -pooler host.");
const endpoint = host.match(/^(ep-[a-z0-9-]+)\./)?.[1];
const expected = process.env.MIGRATION_EXPECTED_ENDPOINT?.trim().toLowerCase();
if (!endpoint || !expected || endpoint !== expected) {
  throw new Error("DATABASE_URL_UNPOOLED does not match MIGRATION_EXPECTED_ENDPOINT.");
}
if (url.searchParams.get("sslmode")?.toLowerCase() === "require") {
  url.searchParams.set("uselibpqcompat", "true");
}

const branchId = process.env.NEON_BRANCH_ID?.trim() || null;
console.log(JSON.stringify({ phase: "guard-passed", branch, branch_id: branchId, endpoint }));

const client = new pg.Client({ connectionString: url.toString(), connectionTimeoutMillis: 10_000 });
try {
  await client.connect();
  const database = await client.query("SELECT current_database() AS name");
  const schemas = await client.query(
    "SELECT EXISTS (SELECT 1 FROM information_schema.schemata WHERE schema_name = 'facility') AS exists",
  );
  const tables = schemas.rows[0].exists
    ? await client.query(
        "SELECT table_name FROM information_schema.tables WHERE table_schema = 'facility' ORDER BY table_name",
      )
    : { rows: [] };
  const hasLedger = tables.rows.some((row) => row.table_name === "schema_migrations");
  const ledger = hasLedger
    ? await client.query("SELECT version, filename FROM facility.schema_migrations ORDER BY version")
    : { rows: [] };
  const hasDatasetTable = tables.rows.some((row) => row.table_name === "dataset_version");
  const datasets = hasDatasetTable
    ? await client.query(
        "SELECT count(*)::int AS total, count(*) FILTER (WHERE status = 'published')::int AS published FROM facility.dataset_version",
      )
    : { rows: [{ total: 0, published: 0 }] };
  const tileViews = schemas.rows[0].exists
    ? await client.query(
        `SELECT table_name FROM information_schema.views
         WHERE table_schema = 'facility'
           AND table_name = ANY($1::text[])
         ORDER BY table_name`,
        [["tile_buildings", "tile_floors", "tile_spaces", "tile_parking_lots", "tile_gates"]],
      )
    : { rows: [] };
  const tileColumns = schemas.rows[0].exists
    ? await client.query(
        `SELECT table_name, column_name FROM information_schema.columns
         WHERE table_schema = 'facility'
           AND table_name = ANY($1::text[])
         ORDER BY table_name, ordinal_position`,
        [["tile_buildings", "tile_floors", "tile_spaces", "tile_parking_lots", "tile_gates"]],
      )
    : { rows: [] };
  const role = await client.query(`
    SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'martin_ro') AS exists,
      (SELECT rolsuper FROM pg_roles WHERE rolname = 'martin_ro') AS superuser,
      (SELECT rolcreatedb FROM pg_roles WHERE rolname = 'martin_ro') AS createdb,
      (SELECT rolcreaterole FROM pg_roles WHERE rolname = 'martin_ro') AS createrole,
      (SELECT rolreplication FROM pg_roles WHERE rolname = 'martin_ro') AS replication,
      (SELECT rolbypassrls FROM pg_roles WHERE rolname = 'martin_ro') AS bypassrls,
      EXISTS (
        SELECT 1 FROM pg_auth_members m
        JOIN pg_roles member ON member.oid = m.member
        JOIN pg_roles granted ON granted.oid = m.roleid
        WHERE member.rolname = 'martin_ro' AND granted.rolname = 'neon_superuser'
      ) AS member_neon_superuser
  `);
  console.log(JSON.stringify({
    phase: "read-only-inspection",
    branch,
    branch_id: branchId,
    endpoint,
    database: database.rows[0].name,
    facility_schema_exists: schemas.rows[0].exists,
    facility_tables: tables.rows.map((row) => row.table_name),
    ledger_exists: hasLedger,
    ledger: ledger.rows,
    tile_views: tileViews.rows.map((row) => row.table_name),
    tile_floor_columns: tileColumns.rows
      .filter((row) => row.table_name === "tile_floors")
      .map((row) => row.column_name),
    dataset_version: datasets.rows[0],
    martin_ro: role.rows[0],
  }, null, 2));
} catch (error) {
  console.error(JSON.stringify({
    phase: "read-only-inspection-failed",
    branch,
    branch_id: branchId,
    endpoint,
    error_code: error.code ?? null,
    error_name: error.name ?? "Error",
  }));
  process.exitCode = 1;
} finally {
  await client.end().catch(() => undefined);
}
