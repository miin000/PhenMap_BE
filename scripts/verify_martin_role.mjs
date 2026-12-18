import pg from "pg";

const { Client } = pg;
const blockedBranches = new Set(["main", "master", "prod", "production"]);
const branch = process.env.MIGRATION_TARGET_BRANCH?.trim();
const configuredBranch = process.env.NEON_BRANCH?.trim();
if (!branch || branch !== configuredBranch || branch !== "dev" || blockedBranches.has(branch.toLowerCase())) {
  throw new Error("Branch guard failed.");
}
const expected = process.env.MIGRATION_EXPECTED_ENDPOINT?.trim().toLowerCase();
if (!expected) throw new Error("MIGRATION_EXPECTED_ENDPOINT is required.");

function guardedUrl(name) {
  const raw = process.env[name];
  if (!raw) throw new Error(`${name} is required.`);
  let url;
  try { url = new URL(raw); } catch { throw new Error(`${name} is not a valid PostgreSQL URL.`); }
  const host = url.hostname.toLowerCase();
  const endpoint = host.match(/^(ep-[a-z0-9-]+)\./)?.[1];
  if (host.includes("-pooler")) throw new Error(`${name} must use a direct endpoint without -pooler.`);
  if (!endpoint || endpoint !== expected) {
    throw new Error(`${name} endpoint does not match MIGRATION_EXPECTED_ENDPOINT.`);
  }
  if (url.searchParams.get("sslmode")?.toLowerCase() === "require") {
    url.searchParams.set("uselibpqcompat", "true");
  }
  return { url: url.toString(), endpoint };
}

const ownerConnection = guardedUrl("DATABASE_URL_UNPOOLED");
const martinConnection = guardedUrl("MARTIN_DATABASE_URL");
const branchId = process.env.NEON_BRANCH_ID?.trim() || null;
console.log(JSON.stringify({ phase: "guard-passed", branch, branch_id: branchId, endpoint: ownerConnection.endpoint }));

const owner = new Client({ connectionString: ownerConnection.url, connectionTimeoutMillis: 10_000 });
let roleState;
try {
  await owner.connect();
  const state = await owner.query(`
    SELECT r.rolsuper AS superuser, r.rolcreatedb AS createdb,
      r.rolcreaterole AS createrole, r.rolreplication AS replication,
      r.rolbypassrls AS bypassrls,
      EXISTS (
        SELECT 1 FROM pg_auth_members m
        JOIN pg_roles member ON member.oid = m.member
        JOIN pg_roles granted ON granted.oid = m.roleid
        WHERE member.rolname = 'martin_ro' AND granted.rolname = 'neon_superuser'
      ) AS member_neon_superuser
    FROM pg_roles r WHERE r.rolname = 'martin_ro'
  `);
  if (state.rowCount !== 1) throw new Error("martin_ro does not exist; refusing to grant.");
  roleState = state.rows[0];
  if (Object.values(roleState).some(Boolean)) throw new Error("martin_ro has unsafe role flags or membership; refusing to grant.");

  await owner.query("BEGIN");
  try {
    await owner.query(`DO $grant$ BEGIN
      EXECUTE format('GRANT CONNECT ON DATABASE %I TO martin_ro', current_database());
      GRANT USAGE ON SCHEMA facility TO martin_ro;
      GRANT SELECT ON facility.tile_buildings, facility.tile_floors, facility.tile_spaces,
        facility.tile_parking_lots, facility.tile_gates TO martin_ro;
    END $grant$`);
    await owner.query("COMMIT");
  } catch (error) {
    await owner.query("ROLLBACK");
    throw error;
  }

  const roleAudit = await owner.query(`
    SELECT r.rolsuper AS superuser, r.rolcreatedb AS createdb,
      r.rolcreaterole AS createrole, r.rolreplication AS replication,
      r.rolbypassrls AS bypassrls,
      EXISTS (
        SELECT 1 FROM pg_auth_members m
        JOIN pg_roles member ON member.oid = m.member
        JOIN pg_roles granted ON granted.oid = m.roleid
        WHERE member.rolname = 'martin_ro' AND granted.rolname = 'neon_superuser'
      ) AS member_neon_superuser,
      has_database_privilege('martin_ro', current_database(), 'CONNECT') AS can_connect,
      has_database_privilege('martin_ro', current_database(), 'CREATE') AS database_create,
      has_database_privilege('martin_ro', current_database(), 'TEMP') AS database_temp,
      has_schema_privilege('martin_ro', 'facility', 'USAGE') AS schema_usage,
      has_schema_privilege('martin_ro', 'facility', 'CREATE') AS schema_create
    FROM pg_roles r WHERE r.rolname = 'martin_ro'
  `);
  const grants = await owner.query(`
    SELECT table_name, privilege_type
    FROM information_schema.role_table_grants
    WHERE grantee = 'martin_ro' AND table_schema = 'facility'
    ORDER BY table_name, privilege_type
  `);
  const effective = await owner.query(`
    SELECT c.relname AS relation_name, p.privilege_type
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    CROSS JOIN (VALUES ('SELECT'), ('INSERT'), ('UPDATE'), ('DELETE'),
                       ('TRUNCATE'), ('REFERENCES'), ('TRIGGER')) p(privilege_type)
    WHERE n.nspname = 'facility'
      AND c.relkind IN ('r', 'v', 'm', 'f', 'p')
      AND has_table_privilege('martin_ro', format('%I.%I', n.nspname, c.relname), p.privilege_type)
    ORDER BY c.relname, p.privilege_type
  `);
  const expectedViews = new Set(["tile_buildings", "tile_floors", "tile_spaces", "tile_parking_lots", "tile_gates"]);
  const effectiveRows = effective.rows;
  const exactPrivileges = effectiveRows.length === 5 && effectiveRows.every(
    (row) => row.privilege_type === "SELECT" && expectedViews.has(row.relation_name),
  );
  const expectedDirectGrants = grants.rows.length === 5 && grants.rows.every(
    (row) => row.privilege_type === "SELECT" && expectedViews.has(row.table_name),
  );
  const grantCheck = await owner.query(`
    SELECT has_table_privilege('martin_ro', 'facility.tile_buildings', 'SELECT') AS tile_select,
      has_table_privilege('martin_ro', 'facility.building_version', 'SELECT') AS base_select,
      has_table_privilege('martin_ro', 'facility.building_version', 'INSERT') AS base_insert
  `);
  const databaseAcl = await owner.query(`
    SELECT COALESCE(grantee_role.rolname, 'PUBLIC') AS grantee,
      acl.privilege_type, acl.is_grantable
    FROM pg_database d
    CROSS JOIN LATERAL aclexplode(COALESCE(d.datacl, acldefault('d', d.datdba))) acl
    LEFT JOIN pg_roles grantee_role ON grantee_role.oid = acl.grantee
    WHERE d.datname = current_database()
      AND (acl.grantee = 0 OR grantee_role.rolname = 'martin_ro')
    ORDER BY grantee, acl.privilege_type
  `);
  console.log(JSON.stringify({
    phase: "grants-applied-and-audited",
    branch,
    branch_id: branchId,
    endpoint: ownerConnection.endpoint,
    role_flags: roleAudit.rows[0],
    role_table_grants: grants.rows,
    database_acl_for_role_and_public: databaseAcl.rows,
    effective_facility_privileges: effectiveRows,
    exact_five_select_only: exactPrivileges && expectedDirectGrants,
    effective_probe: grantCheck.rows[0],
  }, null, 2));
} catch (error) {
  console.error(JSON.stringify({
    phase: "grant-or-owner-audit-failed",
    branch,
    branch_id: branchId,
    endpoint: ownerConnection.endpoint,
    error_code: error.code ?? null,
    error_name: error.name ?? "Error",
  }));
  process.exitCode = 1;
} finally {
  await owner.end().catch(() => undefined);
}

if (process.exitCode) process.exit(1);

const martin = new Client({ connectionString: martinConnection.url, connectionTimeoutMillis: 10_000 });
try {
  await martin.connect();
  const identity = await martin.query("SELECT current_user AS role");
  const view = await martin.query("SELECT count(*)::int AS count FROM facility.tile_buildings");
  let baseTable;
  try {
    await martin.query("SELECT 1 FROM facility.building_version LIMIT 1");
    baseTable = { denied: false, error_code: null };
  } catch (error) {
    baseTable = { denied: error.code === "42501", error_code: error.code ?? null };
  }

  await martin.query("BEGIN");
  let insert;
  try {
    await martin.query("INSERT INTO facility.building_version DEFAULT VALUES");
    insert = { denied: false, error_code: null };
  } catch (error) {
    insert = { denied: error.code === "42501", error_code: error.code ?? null };
  } finally {
    await martin.query("ROLLBACK");
  }
  console.log(JSON.stringify({
    phase: "martin_connection_probes",
    branch,
    branch_id: branchId,
    endpoint: martinConnection.endpoint,
    role: identity.rows[0].role,
    tile_view_select: { allowed: true, count: view.rows[0].count },
    base_table_select: baseTable,
    base_table_insert: insert,
  }, null, 2));
} catch (error) {
  console.error(JSON.stringify({
    phase: "martin_connection_probe_failed",
    branch,
    branch_id: branchId,
    endpoint: martinConnection.endpoint,
    error_code: error.code ?? null,
    error_name: error.name ?? "Error",
  }));
  process.exitCode = 1;
} finally {
  await martin.end().catch(() => undefined);
}
