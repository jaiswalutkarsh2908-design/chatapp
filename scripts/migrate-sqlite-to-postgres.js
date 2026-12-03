const fs = require("node:fs/promises");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { Pool, types } = require("pg");

if (!process.env.DATABASE_URL) {
  throw new Error("Set DATABASE_URL to the destination PostgreSQL connection string.");
}

types.setTypeParser(20, value => Number(value));

const dbPath = path.resolve(process.argv[2] || process.env.DB_PATH || path.join(__dirname, "..", "chat.db"));
const uploadDir = path.resolve(process.env.UPLOAD_DIR || path.join(__dirname, "..", "uploads"));
const source = new DatabaseSync(dbPath, { readOnly: true });
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1, connectionTimeoutMillis: 10000 });

const copyTable = async (client, sourceDb, table, columns, conflict = "(id)") => {
  const sourceColumns = table === "attachments" ? columns.filter(column => column !== "data") : columns;
  const rows = sourceDb.prepare(`SELECT ${sourceColumns.join(",")} FROM ${table}`).all();
  for (const row of rows) {
    const values = [];
    for (const column of columns) {
      if (table === "attachments" && column === "data") {
        const filePath = path.join(uploadDir, row.disk_name);
        values.push(await fs.readFile(filePath));
      } else {
        values.push(row[column]);
      }
    }
    const placeholders = columns.map((_, index) => `$${index + 1}`).join(",");
    await client.query(
      `INSERT INTO ${table}(${columns.join(",")}) VALUES(${placeholders}) ON CONFLICT ${conflict} DO NOTHING`,
      values
    );
  }
  return rows.length;
};

const main = async () => {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const counts = {};
    counts.users = await copyTable(client, source, "users", ["id", "username", "name", "hash", "about", "avatar_id"]);
    counts.groups = await copyTable(client, source, "groups", ["id", "name", "created_by", "created_at"]);
    counts.group_members = await copyTable(client, source, "group_members", ["group_id", "user_id", "role", "joined_at"], "(group_id,user_id)");
    counts.attachments = await copyTable(client, source, "attachments",
      ["id", "owner_id", "filename", "mime", "size", "disk_name", "created_at", "data"]);
    counts.messages = await copyTable(client, source, "messages",
      ["id", "from_id", "to_id", "text", "ts", "status", "upd", "group_id", "file_id", "edited_at", "deleted_at", "reply_to"]);
    counts.reactions = await copyTable(client, source, "reactions",
      ["message_id", "user_id", "emoji"], "(message_id,user_id,emoji)");
    counts.meta = await copyTable(client, source, "meta", ["k", "v"], "(k)");
    for (const table of ["users", "groups"]) {
      await client.query(
        `SELECT setval(pg_get_serial_sequence('${table}', 'id'), COALESCE(MAX(id), 1), MAX(id) IS NOT NULL) FROM ${table}`
      );
    }
    await client.query("COMMIT");
    console.log("Imported row counts:", counts);
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
    source.close();
    await pool.end();
  }
};

main().catch(error => {
  console.error("SQLite to PostgreSQL migration failed:", error.message);
  process.exitCode = 1;
});
