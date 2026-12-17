import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import pg from "pg";

const { Client } = pg;
const MIGRATION_PATTERN = /^\d{3,}_[a-z0-9_]+\.up\.sql$/;
const LOCK_KEY = [74128, 103];
const PROTECTED_BRANCHES = new Set(["main", "master", "prod", "production"]);

function getSafeTarget() {
  const target = process.env.MIGRATION_TARGET_BRANCH?.trim();
  const configuredBranch = process.env.NEON_BRANCH?.trim();
  if (!target || !configuredBranch) {
    throw new Error(
      "MIGRATION_TARGET_BRANCH and NEON_BRANCH are required in the migration environment.",
    );
  }
  if (target !== configuredBranch) {
    throw new Error("MIGRATION_TARGET_BRANCH must exactly match NEON_BRANCH.");
  }
  if (PROTECTED_BRANCHES.has(target.toLowerCase())) {
    throw new Error("Refusing to run migrations against a protected branch.");
  }
  return target;
}

function getEndpointId(connectionString) {
  let parsed;
  try {
    parsed = new URL(connectionString);
  } catch {
    throw new Error("DATABASE_URL_UNPOOLED must be a valid PostgreSQL connection URL.");
  }
  const host = parsed.hostname.toLowerCase();
  if (host.includes("-pooler")) {
    throw new Error("Migrations require the direct endpoint; DATABASE_URL_UNPOOLED must not use -pooler.");
  }
  const endpointId = host.match(/^(ep-[a-z0-9-]+)\./)?.[1];
  if (!endpointId) {
    throw new Error("Could not identify a Neon endpoint id from DATABASE_URL_UNPOOLED host.");
  }

  const expected = process.env.MIGRATION_EXPECTED_ENDPOINT?.trim().toLowerCase();
  if (expected) {
    if (!/^ep-[a-z0-9-]+$/.test(expected)) {
      throw new Error("MIGRATION_EXPECTED_ENDPOINT must be a Neon endpoint id beginning with ep-.");
    }
    if (endpointId !== expected) {
      throw new Error(
        `DATABASE_URL_UNPOOLED endpoint '${endpointId}' does not match MIGRATION_EXPECTED_ENDPOINT '${expected}'.`,
      );
    }
  }
  const sslMode = parsed.searchParams.get("sslmode")?.toLowerCase();
  if (sslMode === "require") {
    parsed.searchParams.set("uselibpqcompat", "true");
  }
  return { endpointId, connectionString: parsed.toString() };
}

function getMigrationTarget(connectionString) {
  let parsed;
  try {
    parsed = new URL(connectionString);
  } catch {
    throw new Error("DATABASE_URL_UNPOOLED must be a valid PostgreSQL connection URL.");
  }

  const localHosts = new Set(["localhost", "127.0.0.1", "::1", "db", "postgres"]);
  if (process.env.MIGRATION_ALLOW_LOCAL === "true" && localHosts.has(parsed.hostname.toLowerCase())) {
    return { endpointId: `local:${parsed.hostname}`, connectionString: parsed.toString() };
  }

  getSafeTarget();
  return getEndpointId(connectionString);
}

function checksum(contents) {
  return createHash("sha256").update(contents).digest("hex");
}

async function listMigrations(directory) {
  const files = await readdir(directory);
  return files.filter((file) => MIGRATION_PATTERN.test(file)).sort();
}

async function run() {
  const connectionString = process.env.DATABASE_URL_UNPOOLED
    ?? (process.env.MIGRATION_ALLOW_LOCAL === "true" ? process.env.DATABASE_URL : undefined);
  if (!connectionString) {
    throw new Error("DATABASE_URL_UNPOOLED is required for direct TCP migrations.");
  }
  const { endpointId, connectionString: driverConnectionString } = getMigrationTarget(connectionString);
  const targetBranch = endpointId.startsWith("local:") ? "local" : process.env.MIGRATION_TARGET_BRANCH;

  const directory = path.join(process.cwd(), "db", "migrations");
  const migrations = await listMigrations(directory);
  const command = process.argv[2] ?? "up";
  if (command !== "up" && command !== "down") {
    throw new Error("Usage: node scripts/migrate.mjs [up|down] [migration-version] [--confirm]");
  }
  const args = process.argv.slice(3);
  const confirm = args.includes("--confirm");
  const requestedVersion = args.find((arg) => !arg.startsWith("--"));
  const unknownArgs = args.filter((arg) => arg !== "--confirm" && arg !== requestedVersion);
  if (unknownArgs.length > 0 || (command === "up" && confirm)) {
    throw new Error("Usage: node scripts/migrate.mjs [up|down] [migration-version] [--confirm]");
  }
  if (command === "down" && !confirm) {
    throw new Error("Rolling back a migration requires the explicit --confirm flag.");
  }
  const branchId = process.env.NEON_BRANCH_ID?.trim();
  const branchIdLog = branchId ? `; branch_id=${branchId}` : "";
  console.log(`Migration target branch=${targetBranch}${branchIdLog}; endpoint=${endpointId}`);

  const client = new Client({ connectionString: driverConnectionString, connectionTimeoutMillis: 10_000 });
  await client.connect();
  try {
    await client.query("SELECT pg_advisory_lock($1, $2)", LOCK_KEY);
    await client.query("CREATE SCHEMA IF NOT EXISTS facility");
    await client.query(`
      CREATE TABLE IF NOT EXISTS facility.schema_migrations (
        version text PRIMARY KEY,
        filename text NOT NULL,
        checksum text NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT now()
      )
    `);

    if (command === "up") {
      await migrateUp(client, directory, migrations);
    } else {
      await migrateDown(client, directory, migrations, requestedVersion);
    }
  } finally {
    try {
      await client.query("SELECT pg_advisory_unlock($1, $2)", LOCK_KEY);
    } finally {
      await client.end();
    }
  }
}

async function migrateUp(client, directory, migrations) {
  const applied = await client.query(
    "SELECT version, filename, checksum FROM facility.schema_migrations ORDER BY version",
  );
  const appliedByVersion = new Map(applied.rows.map((row) => [row.version, row]));

  for (const filename of migrations) {
    const version = filename.slice(0, filename.indexOf("_"));
    const sql = await readFile(path.join(directory, filename), "utf8");
    const fileChecksum = checksum(sql);
    const recorded = appliedByVersion.get(version);
    if (recorded) {
      if (recorded.filename !== filename || recorded.checksum !== fileChecksum) {
        throw new Error(`Applied migration ${version} changed; create a new migration instead.`);
      }
      continue;
    }

    await client.query("BEGIN");
    try {
      await client.query(sql);
      await client.query(
        "INSERT INTO facility.schema_migrations (version, filename, checksum) VALUES ($1, $2, $3)",
        [version, filename, fileChecksum],
      );
      await client.query("COMMIT");
      console.log(`Applied ${filename}`);
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
  }
}

async function migrateDown(client, directory, migrations, requestedVersion) {
  const result = await client.query(
    "SELECT version, filename FROM facility.schema_migrations ORDER BY version DESC LIMIT 1",
  );
  const latest = result.rows[0];
  if (!latest) {
    console.log("No applied migrations to roll back.");
    return;
  }
  if (requestedVersion && requestedVersion !== latest.version) {
    throw new Error(`Only the latest migration (${latest.version}) can be rolled back.`);
  }

  const upFilename = migrations.find((filename) => filename === latest.filename);
  if (!upFilename) throw new Error(`Migration file ${latest.filename} is missing.`);
  const downFilename = upFilename.replace(/\.up\.sql$/, ".down.sql");
  const sql = await readFile(path.join(directory, downFilename), "utf8");

  await client.query("BEGIN");
  try {
    await client.query(sql);
    await client.query("DELETE FROM facility.schema_migrations WHERE version = $1", [latest.version]);
    await client.query("COMMIT");
    console.log(`Rolled back ${downFilename}`);
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

await run();
