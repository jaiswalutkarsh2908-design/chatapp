const express = require("express"), http = require("http"), path = require("path"), fs = require("fs"), crypto = require("crypto");
const { Server } = require("socket.io"), { DatabaseSync: Database } = require("node:sqlite");
const bcrypt = require("bcryptjs"), jwt = require("jsonwebtoken"), multer = require("multer");
const { Pool, types } = require("pg");

const PORT = process.env.PORT || 3000;
const HOST = process.env.HOST || "0.0.0.0";
const SECRET = process.env.JWT_SECRET || "dev-only-change-me";
if (!process.env.JWT_SECRET) console.warn("WARNING: Set JWT_SECRET before deploying to production.");

types.setTypeParser(20, value => Number(value));
const pool = process.env.DATABASE_URL
  ? new Pool({ connectionString: process.env.DATABASE_URL, max: 5, connectionTimeoutMillis: 10000 })
  : null;
const db = pool ? null : new Database(path.resolve(process.env.DB_PATH || path.join(__dirname, "chat.db")));
const sqlForPostgres = sql => {
  let index = 0;
  return sql.replace(/\?/g, () => `$${++index}`);
};
const all = async (sql, params = []) => pool
  ? (await pool.query(sqlForPostgres(sql), params)).rows
  : db.prepare(sql).all(...params);
const one = async (sql, params = []) => pool
  ? (await pool.query(sqlForPostgres(sql), params)).rows[0] || null
  : db.prepare(sql).get(...params) || null;
const run = async (sql, params = []) => pool
  ? pool.query(sqlForPostgres(sql), params)
  : db.prepare(sql).run(...params);
let writeQueue = Promise.resolve();
const serializeWrite = operation => {
  const result = writeQueue.then(operation);
  writeQueue = result.then(() => undefined, () => undefined);
  return result;
};

const initializeDatabase = async () => {
  if (pool) {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS users(id BIGSERIAL PRIMARY KEY, username TEXT UNIQUE NOT NULL, name TEXT NOT NULL, hash TEXT NOT NULL, about TEXT NOT NULL DEFAULT '', avatar_id TEXT);
      CREATE TABLE IF NOT EXISTS messages(id TEXT PRIMARY KEY, from_id BIGINT NOT NULL, to_id BIGINT NOT NULL, text TEXT NOT NULL, ts BIGINT NOT NULL, status TEXT NOT NULL, upd BIGINT NOT NULL, group_id BIGINT, file_id TEXT, edited_at BIGINT, deleted_at BIGINT, reply_to TEXT);
      CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v BIGINT);
      CREATE TABLE IF NOT EXISTS groups(id BIGSERIAL PRIMARY KEY, name TEXT NOT NULL, created_by BIGINT NOT NULL, created_at BIGINT NOT NULL);
      CREATE TABLE IF NOT EXISTS group_members(group_id BIGINT NOT NULL, user_id BIGINT NOT NULL, role TEXT NOT NULL DEFAULT 'member', joined_at BIGINT NOT NULL, PRIMARY KEY(group_id,user_id));
      CREATE TABLE IF NOT EXISTS attachments(id TEXT PRIMARY KEY, owner_id BIGINT NOT NULL, filename TEXT NOT NULL, mime TEXT NOT NULL, size BIGINT NOT NULL, disk_name TEXT NOT NULL, created_at BIGINT NOT NULL, data BYTEA);
      ALTER TABLE attachments ADD COLUMN IF NOT EXISTS data BYTEA;
      CREATE TABLE IF NOT EXISTS reactions(message_id TEXT NOT NULL, user_id BIGINT NOT NULL, emoji TEXT NOT NULL, PRIMARY KEY(message_id,user_id,emoji));
      ALTER TABLE users ADD COLUMN IF NOT EXISTS about TEXT NOT NULL DEFAULT '';
      ALTER TABLE users ADD COLUMN IF NOT EXISTS avatar_id TEXT;
      ALTER TABLE messages ADD COLUMN IF NOT EXISTS group_id BIGINT;
      ALTER TABLE messages ADD COLUMN IF NOT EXISTS file_id TEXT;
      ALTER TABLE messages ADD COLUMN IF NOT EXISTS edited_at BIGINT;
      ALTER TABLE messages ADD COLUMN IF NOT EXISTS deleted_at BIGINT;
      ALTER TABLE messages ADD COLUMN IF NOT EXISTS reply_to TEXT;
      INSERT INTO meta(k,v) VALUES('seq',0) ON CONFLICT(k) DO NOTHING;
      CREATE INDEX IF NOT EXISTS idx_upd ON messages(upd);
      CREATE INDEX IF NOT EXISTS idx_group_upd ON messages(group_id,upd);
      CREATE INDEX IF NOT EXISTS idx_messages_from_upd ON messages(from_id,upd);
      CREATE INDEX IF NOT EXISTS idx_messages_to_upd ON messages(to_id,upd);
      CREATE INDEX IF NOT EXISTS idx_messages_group_ts ON messages(group_id,ts);
      CREATE INDEX IF NOT EXISTS idx_group_members_user ON group_members(user_id,group_id);
    `);
    return;
  }
  db.exec(`
    PRAGMA journal_mode=WAL;
    PRAGMA foreign_keys=ON;
    CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT UNIQUE NOT NULL, name TEXT NOT NULL, hash TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS messages(id TEXT PRIMARY KEY, from_id INTEGER NOT NULL, to_id INTEGER NOT NULL, text TEXT NOT NULL, ts INTEGER NOT NULL, status TEXT NOT NULL, upd INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS idx_upd ON messages(upd);
    CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v INTEGER);
    CREATE TABLE IF NOT EXISTS groups(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, created_by INTEGER NOT NULL, created_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS group_members(group_id INTEGER NOT NULL, user_id INTEGER NOT NULL, role TEXT NOT NULL DEFAULT 'member', joined_at INTEGER NOT NULL, PRIMARY KEY(group_id,user_id));
    CREATE TABLE IF NOT EXISTS attachments(id TEXT PRIMARY KEY, owner_id INTEGER NOT NULL, filename TEXT NOT NULL, mime TEXT NOT NULL, size INTEGER NOT NULL, disk_name TEXT NOT NULL, created_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS reactions(message_id TEXT NOT NULL, user_id INTEGER NOT NULL, emoji TEXT NOT NULL, PRIMARY KEY(message_id,user_id,emoji));`);
  const columns = table => new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(row => row.name));
  const addColumn = (table, name, definition) => { if (!columns(table).has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`); };
  addColumn("users", "about", "TEXT NOT NULL DEFAULT ''");
  addColumn("users", "avatar_id", "TEXT");
  addColumn("messages", "group_id", "INTEGER");
  addColumn("messages", "file_id", "TEXT");
  addColumn("messages", "edited_at", "INTEGER");
  addColumn("messages", "deleted_at", "INTEGER");
  addColumn("messages", "reply_to", "TEXT");
  db.exec(`
    INSERT INTO meta(k,v) VALUES('seq',0) ON CONFLICT(k) DO NOTHING;
    CREATE INDEX IF NOT EXISTS idx_group_upd ON messages(group_id,upd);
    CREATE INDEX IF NOT EXISTS idx_messages_from_upd ON messages(from_id,upd);
    CREATE INDEX IF NOT EXISTS idx_messages_to_upd ON messages(to_id,upd);
    CREATE INDEX IF NOT EXISTS idx_messages_group_ts ON messages(group_id,ts);
    CREATE INDEX IF NOT EXISTS idx_group_members_user ON group_members(user_id,group_id);`);
};

const bump = async () => {
  if (pool) return Number((await one("UPDATE meta SET v=v+1 WHERE k='seq' RETURNING v")).v);
  db.prepare("UPDATE meta SET v=v+1 WHERE k='seq'").run();
  return Number(db.prepare("SELECT v FROM meta WHERE k='seq'").get().v);
};
const getMsg = async id => one(`
SELECT m.*,a.filename AS file_name,a.mime AS file_mime,a.size AS file_size
FROM messages m LEFT JOIN attachments a ON a.id=m.file_id WHERE m.id=?`, [id]);
const pub = u => u && ({ id: u.id, username: u.username, name: u.name, about: u.about || "", avatarId: u.avatar_id || null });
const userById = id => one("SELECT id,username,name,about,avatar_id FROM users WHERE id=?", [id]);
const member = async (groupId, userId) => !!await one("SELECT 1 FROM group_members WHERE group_id=? AND user_id=?", [groupId, userId]);
const reactionRows = async (messageId, uid) => (await all(`
SELECT emoji, COUNT(*) AS count, MAX(CASE WHEN user_id=? THEN 1 ELSE 0 END) AS mine
FROM reactions WHERE message_id=? GROUP BY emoji`, [uid, messageId])).map(r => ({ emoji: r.emoji, count: Number(r.count), mine: !!r.mine }));
const replyPreview = async replyId => {
  if (!replyId) return null;
  const r = await one(`
    SELECT m.id,m.from_id,m.text,m.deleted_at,a.filename AS file_name
    FROM messages m LEFT JOIN attachments a ON a.id=m.file_id WHERE m.id=?`, [replyId]);
  return r ? { id: r.id, from_id: r.from_id, text: r.deleted_at ? "" : r.text, file_name: r.deleted_at ? null : r.file_name, deleted_at: r.deleted_at } : null;
};
const forUser = async (row, uid) => ({
  ...row,
  ...(row.file_id ? await one("SELECT filename AS file_name,mime AS file_mime,size AS file_size FROM attachments WHERE id=?", [row.file_id]) : {}),
  reactions: await reactionRows(row.id, uid),
  reply: await replyPreview(row.reply_to)
});

const app = express();
app.set("trust proxy", 1);
const uploadDir = path.resolve(process.env.UPLOAD_DIR || path.join(__dirname, "uploads"));
fs.mkdirSync(uploadDir, { recursive: true });
const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, uploadDir),
  filename: (req, file, cb) => cb(null, crypto.randomUUID())
});
const acceptedMime = /^(image\/(jpeg|png|gif|webp)|video\/(mp4|webm|quicktime)|audio\/(mpeg|ogg|mp4|webm|wav)|application\/pdf|text\/plain)$/i;
const upload = multer({
  storage,
  limits: { fileSize: 15 * 1024 * 1024, files: 1 },
  fileFilter: (req, file, cb) => {
    const accepted = acceptedMime.test(file.mimetype);
    cb(accepted ? null : new Error("Unsupported file type."), accepted);
  }
});
app.use(express.json({ limit: "20kb" }));
app.use(express.static(path.join(__dirname, "public")));
const asyncRoute = handler => (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
app.get("/health", asyncRoute(async (req, res) => {
  await one("SELECT 1");
  res.status(200).json({ ok: true });
}));

const tries = new Map();
const limited = (req, res, next) => {
  const k = req.ip, now = Date.now(), t = (tries.get(k) || []).filter(x => now - x < 600000);
  if (tries.size > 1000) {
    for (const [ip, list] of tries) {
      const active = list.filter(x => now - x < 600000);
      if (active.length) tries.set(ip, active); else tries.delete(ip);
    }
  }
  if (t.length >= 20) return res.status(429).json({ error: "Too many attempts. Please try again in 10 minutes." });
  t.push(now); tries.set(k, t); next();
};
const sign = u => jwt.sign({ id: u.id }, SECRET, { expiresIn: "60d" });
const auth = (req, res, next) => {
  try { req.uid = jwt.verify((req.headers.authorization || "").replace("Bearer ", ""), SECRET).id; next(); }
  catch (e) { res.status(401).json({ error: "Please log in to continue." }); }
};
const saveUpload = (req, res, next) => upload.single("file")(req, res, err => {
  if (err) return res.status(err.code === "LIMIT_FILE_SIZE" ? 413 : 400).json({ error: err.message });
  next();
});
const saveAttachment = async (file, uid) => {
  const id = crypto.randomUUID();
  const filename = String(file.originalname || "attachment").replace(/[\\/\0-\x1f\x7f]/g, "_").slice(0, 180) || "attachment";
  if (pool) {
    try {
      const data = await fs.promises.readFile(file.path);
      await run("INSERT INTO attachments(id,owner_id,filename,mime,size,disk_name,created_at,data) VALUES(?,?,?,?,?,?,?,?)",
        [id, uid, filename, file.mimetype, file.size, file.filename, Date.now(), data]);
    } finally {
      await fs.promises.unlink(file.path).catch(error => {
        if (error.code !== "ENOENT") throw error;
      });
    }
  } else {
    await run("INSERT INTO attachments(id,owner_id,filename,mime,size,disk_name,created_at) VALUES(?,?,?,?,?,?,?)",
      [id, uid, filename, file.mimetype, file.size, file.filename, Date.now()]);
  }
  return id;
};
const cleanupUnusedAttachment = async id => {
  if (!id) return;
  const stillUsed = await one("SELECT 1 FROM messages WHERE file_id=? UNION SELECT 1 FROM users WHERE avatar_id=? LIMIT 1", [id, id]);
  if (stillUsed) return;
  const att = await one("SELECT disk_name FROM attachments WHERE id=?", [id]);
  if (att) {
    await run("DELETE FROM attachments WHERE id=?", [id]);
    if (!pool) {
      await fs.promises.unlink(path.join(uploadDir, att.disk_name)).catch(error => {
        if (error.code !== "ENOENT") throw error;
      });
    }
  }
};

app.post("/api/register", limited, asyncRoute(async (req, res) => {
  const { username, name, password } = req.body || {};
  const un = String(username || "").trim().toLowerCase();
  if (!/^[a-z0-9_.+-]{3,30}$/.test(un)) return res.status(400).json({ error: "Username must be 3–30 characters (a–z, 0–9, _, ., +, -)." });
  if (String(password || "").length < 6) return res.status(400).json({ error: "Password must be at least 6 characters long." });
  if (!String(name || "").trim()) return res.status(400).json({ error: "Please enter your name." });
  const u = await one("INSERT INTO users(username,name,hash) VALUES(?,?,?) ON CONFLICT(username) DO NOTHING RETURNING id",
    [un, String(name).trim().slice(0, 40), bcrypt.hashSync(password, 10)]);
  if (!u) return res.status(409).json({ error: "That username is already taken." });
  const account = await one("SELECT * FROM users WHERE id=?", [u.id]);
  res.json({ token: sign(account), user: pub(await userById(u.id)) });
}));
app.post("/api/login", limited, asyncRoute(async (req, res) => {
  const { username, password } = req.body || {};
  const u = await one("SELECT * FROM users WHERE username=?", [String(username || "").trim().toLowerCase()]);
  if (!u || !bcrypt.compareSync(String(password || ""), u.hash)) return res.status(401).json({ error: "Incorrect username or password." });
  res.json({ token: sign(u), user: pub(u) });
}));
app.get("/api/me", auth, asyncRoute(async (req, res) => {
  const u = await userById(req.uid);
  if (!u) return res.status(404).json({ error: "Account not found." });
  res.json(pub(u));
}));
app.patch("/api/me", auth, asyncRoute(async (req, res) => {
  const body = req.body || {}, name = String(body.name || "").trim(), about = String(body.about || "").trim();
  if (!name || name.length > 40) return res.status(400).json({ error: "Name must be between 1 and 40 characters." });
  if (about.length > 140) return res.status(400).json({ error: "About must be 140 characters or fewer." });
  await run("UPDATE users SET name=?,about=? WHERE id=?", [name, about, req.uid]);
  const profile = pub(await userById(req.uid));
  io.emit("profileChanged", profile);
  res.json(profile);
}));
app.post("/api/me/avatar", auth, saveUpload, asyncRoute(async (req, res) => {
  if (!req.file) return res.status(400).json({ error: "Choose an image to upload." });
  if (!req.file.mimetype.startsWith("image/") || req.file.size > 2 * 1024 * 1024) {
    fs.unlinkSync(req.file.path);
    return res.status(400).json({ error: "Profile photos must be images up to 2 MB." });
  }
  const prev = await one("SELECT avatar_id FROM users WHERE id=?", [req.uid]);
  const id = await saveAttachment(req.file, req.uid);
  await run("UPDATE users SET avatar_id=? WHERE id=?", [id, req.uid]);
  if (prev && prev.avatar_id && prev.avatar_id !== id) await cleanupUnusedAttachment(prev.avatar_id);
  const profile = pub(await userById(req.uid));
  io.emit("profileChanged", profile);
  res.json(profile);
}));
app.get("/api/users", auth, asyncRoute(async (req, res) => {
  if (req.query.ids) {
    const ids = String(req.query.ids).split(",").map(Number).filter(Number.isInteger).slice(0, 100);
    const users = await Promise.all(ids.map(userById));
    return res.json(users.filter(Boolean).map(pub));
  }
  const q = String(req.query.q || "").trim().toLowerCase().replace(/[%_]/g, "");
  if (q.length < 2) return res.json([]);
  res.json((await all("SELECT id,username,name,about,avatar_id FROM users WHERE (username LIKE ? OR lower(name) LIKE ?) AND id!=? LIMIT 20",
    [q + "%", "%" + q + "%", req.uid])).map(pub));
}));

const groupInfo = async id => {
  const group = await one("SELECT id,name,created_by,created_at FROM groups WHERE id=?", [id]);
  if (!group) return null;
  group.members = (await all(`
    SELECT u.id,u.username,u.name,u.about,u.avatar_id,m.role
    FROM group_members m JOIN users u ON u.id=m.user_id WHERE m.group_id=? ORDER BY m.joined_at`, [id])).map(u => ({ ...pub(u), role: u.role }));
  return group;
};
app.get("/api/groups", auth, asyncRoute(async (req, res) => {
  const rows = await all("SELECT g.id FROM groups g JOIN group_members m ON m.group_id=g.id WHERE m.user_id=? ORDER BY g.created_at DESC", [req.uid]);
  res.json(await Promise.all(rows.map(g => groupInfo(g.id))));
}));
app.post("/api/groups", auth, asyncRoute(async (req, res) => {
  const body = req.body || {}, name = String(body.name || "").trim(), handles = Array.isArray(body.members) ? body.members : [];
  if (!name || name.length > 60) return res.status(400).json({ error: "Group name must be between 1 and 60 characters." });
  const cleanHandles = [...new Set(handles.map(x => String(x).trim().replace(/^@/, "").toLowerCase()).filter(Boolean))];
  if (cleanHandles.length < 1 || cleanHandles.length > 49) return res.status(400).json({ error: "Add between 1 and 49 other members." });
  const users = (await Promise.all(cleanHandles.map(username => one("SELECT id FROM users WHERE username=?", [username])))).filter(Boolean);
  if (users.length !== cleanHandles.length) {
    return res.status(400).json({ error: "One or more usernames were not found. Check the names and try again." });
  }
  if (users.some(u => u.id === req.uid)) return res.status(400).json({ error: "You are already included in the group." });
  const group = await one("INSERT INTO groups(name,created_by,created_at) VALUES(?,?,?) RETURNING id", [name, req.uid, Date.now()]);
  await run("INSERT INTO group_members(group_id,user_id,role,joined_at) VALUES(?,?,?,?)", [group.id, req.uid, "admin", Date.now()]);
  for (const user of users) await run("INSERT INTO group_members(group_id,user_id,role,joined_at) VALUES(?,?,?,?)", [group.id, user.id, "member", Date.now()]);
  await notifyGroup(group.id);
  res.status(201).json(await groupInfo(group.id));
}));
app.get("/api/groups/:id/messages", auth, asyncRoute(async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || !await member(id, req.uid)) return res.status(403).json({ error: "You are not a member of this group." });
  const rows = (await all("SELECT * FROM messages WHERE group_id=? ORDER BY ts DESC LIMIT 200", [id])).reverse();
  res.json(await Promise.all(rows.map(r => forUser(r, req.uid))));
}));
app.post("/api/groups/:id/members", auth, asyncRoute(async (req, res) => {
  const id = Number(req.params.id), body = req.body || {}, user = await one("SELECT id FROM users WHERE username=?", [String(body.username || "").trim().replace(/^@/, "").toLowerCase()]);
  const current = await one("SELECT role FROM group_members WHERE group_id=? AND user_id=?", [id, req.uid]);
  if (!current) return res.status(403).json({ error: "You are not a member of this group." });
  if (current.role !== "admin") return res.status(403).json({ error: "Only a group admin can add members." });
  if (!user) return res.status(404).json({ error: "Username not found." });
  if (await member(id, user.id)) return res.status(409).json({ error: "That user is already in this group." });
  if (Number((await one("SELECT COUNT(*) AS n FROM group_members WHERE group_id=?", [id])).n) >= 50) return res.status(400).json({ error: "Groups can have up to 50 members." });
  await run("INSERT INTO group_members(group_id,user_id,role,joined_at) VALUES(?,?,?,?) ON CONFLICT DO NOTHING", [id, user.id, "member", Date.now()]);
  await notifyGroup(id);
  res.json(await groupInfo(id));
}));
app.delete("/api/groups/:id/members/me", auth, asyncRoute(async (req, res) => {
  const id = Number(req.params.id);
  const current = await one("SELECT role FROM group_members WHERE group_id=? AND user_id=?", [id, req.uid]);
  if (!current) return res.status(404).json({ error: "You are not a member of this group." });
  await run("DELETE FROM group_members WHERE group_id=? AND user_id=?", [id, req.uid]);
  const nextAdmin = await one("SELECT user_id FROM group_members WHERE group_id=? ORDER BY joined_at LIMIT 1", [id]);
  if (nextAdmin && current.role === "admin") await run("UPDATE group_members SET role='admin' WHERE group_id=? AND user_id=?", [id, nextAdmin.user_id]);
  if (!nextAdmin) await run("DELETE FROM groups WHERE id=?", [id]);
  await notifyGroup(id);
  io.to("u:" + req.uid).emit("groupsChanged");
  res.status(204).end();
}));
app.delete("/api/groups/:id/members/:userId", auth, asyncRoute(async (req, res) => {
  const id = Number(req.params.id), targetId = Number(req.params.userId);
  if (!Number.isInteger(targetId)) return res.status(400).json({ error: "Invalid member." });
  const current = await one("SELECT role FROM group_members WHERE group_id=? AND user_id=?", [id, req.uid]);
  if (!current) return res.status(403).json({ error: "You are not a member of this group." });
  if (current.role !== "admin") return res.status(403).json({ error: "Only a group admin can remove members." });
  if (targetId === req.uid) return res.status(400).json({ error: "Use Leave group to remove yourself." });
  if (!await member(id, targetId)) return res.status(404).json({ error: "User is not in this group." });
  await run("DELETE FROM group_members WHERE group_id=? AND user_id=?", [id, targetId]);
  await notifyGroup(id);
  io.to("u:" + targetId).emit("groupsChanged");
  res.json(await groupInfo(id));
}));

const canReadAttachment = (id, uid) => one(`
  SELECT 1 FROM attachments a WHERE a.id=? AND (
    a.owner_id=? OR EXISTS(SELECT 1 FROM users u WHERE u.avatar_id=a.id) OR EXISTS(
      SELECT 1 FROM messages m WHERE m.file_id=a.id AND
      (m.group_id IS NULL AND (m.from_id=? OR m.to_id=?) OR m.group_id IN
        (SELECT group_id FROM group_members WHERE user_id=?))
    )
  )`, [id, uid, uid, uid, uid]).then(Boolean);
app.post("/api/uploads", auth, saveUpload, asyncRoute(async (req, res) => {
  if (!req.file) return res.status(400).json({ error: "Choose a file to upload." });
  const id = await saveAttachment(req.file, req.uid);
  res.status(201).json({ id, name: path.basename(req.file.originalname).slice(0, 180), mime: req.file.mimetype, size: req.file.size });
}));
app.get("/api/uploads/:id", auth, asyncRoute(async (req, res) => {
  if (!await canReadAttachment(req.params.id, req.uid)) return res.status(404).json({ error: "File not found." });
  const file = await one("SELECT * FROM attachments WHERE id=?", [req.params.id]);
  if (!file || (pool ? !file.data : !fs.existsSync(path.join(uploadDir, file.disk_name)))) {
    return res.status(404).json({ error: "File is no longer available." });
  }
  res.set("X-Content-Type-Options", "nosniff");
  res.type(file.mime).set("Content-Disposition", `inline; filename*=UTF-8''${encodeURIComponent(file.filename)}`);
  if (pool) res.send(file.data);
  else res.sendFile(path.join(uploadDir, file.disk_name));
}));
app.get("/api/ice", auth, (req, res) => {
  const s = [{ urls: "stun:stun.l.google.com:19302" }];
  if (process.env.TURN_URL) s.push({ urls: process.env.TURN_URL.split(","), username: process.env.TURN_USER, credential: process.env.TURN_PASS });
  res.json(s);
});

app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  console.error(err);
  res.status(500).json({ error: "An unexpected server error occurred." });
});

const server = http.createServer(app);
const io = new Server(server);
io.use((s, next) => {
  try { s.uid = jwt.verify(s.handshake.auth.token, SECRET).id; next(); } catch (e) { next(new Error("auth")); }
});
const isOn = id => (io.sockets.adapter.rooms.get("u:" + id) || { size: 0 }).size > 0;
const notifyGroup = async id => (await all("SELECT user_id FROM group_members WHERE group_id=?", [id]))
  .forEach(({ user_id: uid }) => io.to("u:" + uid).emit("groupsChanged"));
const push = async row => {
  if (row.group_id) {
    for (const { user_id: uid } of await all("SELECT user_id FROM group_members WHERE group_id=?", [row.group_id])) {
      io.to("u:" + uid).emit("msg", await forUser(row, uid));
    }
  } else {
    io.to("u:" + row.from_id).emit("msg", await forUser(row, row.from_id));
    if (row.to_id !== row.from_id) io.to("u:" + row.to_id).emit("msg", await forUser(row, row.to_id));
  }
};
const messageRecipient = (message, uid) => message.group_id
  ? member(message.group_id, uid)
  : message.from_id === uid || message.to_id === uid;
const socketHandler = (event, handler) => (...args) => {
  const callback = typeof args[args.length - 1] === "function" ? args[args.length - 1] : null;
  Promise.resolve().then(() => handler(...args)).catch(error => {
    console.error(`Socket event '${event}' failed`, error);
    if (callback) callback({ ok: false, error: "Unable to process this request." });
  });
};

io.on("connection", s => {
  const me = s.uid;
  s.join("u:" + me);
  s.emit("online", [...new Set([...io.sockets.sockets.values()].map(x => x.uid))]);
  s.broadcast.emit("pres", { id: me, on: true });

  s.on("sync", socketHandler("sync", async (since, cb) => {
    if (typeof cb !== "function") return;
    const rows = await all(`
      SELECT * FROM messages
      WHERE ((group_id IS NULL AND (from_id=? OR to_id=?)) OR group_id IN
        (SELECT group_id FROM group_members WHERE user_id=?))
        AND upd>? ORDER BY upd LIMIT 2000`, [me, me, me, Number(since) || 0]);
    cb(await Promise.all(rows.map(row => forUser(row, me))));
  }));
  s.on("msg", socketHandler("msg", async (m, cb) => {
    cb = typeof cb === "function" ? cb : () => {};
    if (!m || typeof m.id !== "string" || m.id.length > 64 || typeof m.text !== "string" || (m.file_id && typeof m.file_id !== "string")) return cb({ ok: false });
    const text = m.text.trim().slice(0, 4000), groupId = m.group_id ? Number(m.group_id) : null, to = Number(m.to);
    if (!text && !m.file_id) return cb({ ok: false });
    if (m.file_id && !await one("SELECT 1 FROM attachments WHERE id=? AND owner_id=?", [m.file_id, me])) return cb({ ok: false });
    if (groupId) {
      if (!await member(groupId, me)) return cb({ ok: false });
    } else if (!Number.isInteger(to) || to === me || !await one("SELECT 1 FROM users WHERE id=?", [to])) return cb({ ok: false });
    let replyTo = m.reply_to && typeof m.reply_to === "string" && m.reply_to.length <= 64 ? m.reply_to : null;
    if (replyTo) {
      const ref = await getMsg(replyTo);
      const sameConv = ref && (groupId ? ref.group_id === groupId : !ref.group_id && ((ref.from_id === me && ref.to_id === to) || (ref.from_id === to && ref.to_id === me)));
      if (!sameConv) replyTo = null;
    }
    const result = await serializeWrite(async () => {
      const existing = await getMsg(m.id);
      if (existing) return { row: existing, inserted: false };
      await run(`INSERT INTO messages(id,from_id,to_id,text,ts,status,upd,group_id,file_id,edited_at,deleted_at,reply_to)
        VALUES(?,?,?,?,?,?,?,?,?,NULL,NULL,?)`, [m.id, me, groupId ? me : to, text, Date.now(), "sent", await bump(), groupId, m.file_id || null, replyTo]);
      return { row: await getMsg(m.id), inserted: true };
    });
    if (result.row.from_id !== me) return cb({ ok: false });
    if (result.inserted) await push(result.row);
    cb({ ok: true, row: await forUser(result.row, me) });
  }));
  s.on("typing", socketHandler("typing", async d => {
    if (!d) return;
    const typing = !!d.typing;
    if (d.group_id) {
      const gid = Number(d.group_id);
      if (!Number.isInteger(gid) || !await member(gid, me)) return;
      for (const { user_id: uid } of await all("SELECT user_id FROM group_members WHERE group_id=? AND user_id!=?", [gid, me])) {
        io.to("u:" + uid).emit("typing", { from: me, group_id: gid, typing });
      }
    } else if (Number.isInteger(d.to) && d.to !== me) {
      io.to("u:" + d.to).emit("typing", { from: me, typing });
    }
  }));
  s.on("status", socketHandler("status", async d => {
    if (!d || !Array.isArray(d.ids) || !["delivered", "read"].includes(d.status)) return;
    for (const id of d.ids.slice(0, 200)) {
      const updated = await serializeWrite(async () => {
        const r = await getMsg(String(id));
        if (!r || r.group_id || r.to_id !== me || r.status === "read" || r.status === d.status) return null;
        await run("UPDATE messages SET status=?, upd=? WHERE id=?", [d.status, await bump(), r.id]);
        return getMsg(r.id);
      });
      if (updated) await push(updated);
    }
  }));
  s.on("edit", socketHandler("edit", async (d, cb) => {
    const text = String(d && d.text || "").trim();
    const updated = d && await serializeWrite(async () => {
      const r = await getMsg(String(d.id));
      if (!r || r.from_id !== me || !await messageRecipient(r, me) || r.deleted_at || !text || text.length > 4000) return null;
      await run("UPDATE messages SET text=?,edited_at=?,upd=? WHERE id=?", [text, Date.now(), await bump(), r.id]);
      return getMsg(r.id);
    });
    if (!updated) return cb && cb({ ok: false });
    await push(updated); if (cb) cb({ ok: true, row: await forUser(updated, me) });
  }));
  s.on("delete", socketHandler("delete", async (d, cb) => {
    const result = d && await serializeWrite(async () => {
      const r = await getMsg(String(d.id));
      if (!r || r.from_id !== me || !await messageRecipient(r, me) || r.deleted_at) return { error: "This message could not be deleted." };
      if (Date.now() - r.ts > 15 * 60 * 1000) return { error: "Messages can only be deleted within 15 minutes." };
      const oldFileId = r.file_id;
      await run("UPDATE messages SET text='',file_id=NULL,deleted_at=?,upd=? WHERE id=?", [Date.now(), await bump(), r.id]);
      if (oldFileId) await cleanupUnusedAttachment(oldFileId);
      return { row: await getMsg(r.id) };
    });
    if (!result || result.error) return cb && cb({ ok: false, error: result && result.error || "This message could not be deleted." });
    await push(result.row); if (cb) cb({ ok: true });
  }));
  s.on("react", socketHandler("react", async (d, cb) => {
    const emoji = String(d && d.emoji || "");
    const updated = d && await serializeWrite(async () => {
      const r = await getMsg(String(d.id));
      if (!r || r.deleted_at || !await messageRecipient(r, me) || !["👍", "❤️", "😂", "😮", "😢", "🙏"].includes(emoji)) return null;
      const existing = await one("SELECT 1 FROM reactions WHERE message_id=? AND user_id=? AND emoji=?", [r.id, me, emoji]);
      if (existing) await run("DELETE FROM reactions WHERE message_id=? AND user_id=? AND emoji=?", [r.id, me, emoji]);
      else await run("INSERT INTO reactions(message_id,user_id,emoji) VALUES(?,?,?)", [r.id, me, emoji]);
      await run("UPDATE messages SET upd=? WHERE id=?", [await bump(), r.id]);
      return getMsg(r.id);
    });
    if (!updated) return cb && cb({ ok: false });
    await push(updated); if (cb) cb({ ok: true });
  }));
  s.on("sig", d => {
    if (!d || !Number.isInteger(d.to) || d.to === me || typeof d.t !== "string") return;
    if (d.t === "offer" && !isOn(d.to)) return s.emit("sig", { t: "offline", from: d.to });
    io.to("u:" + d.to).emit("sig", { ...d, from: me });
  });
  s.on("disconnect", () => { if (!isOn(me)) io.emit("pres", { id: me, on: false }); });
});

initializeDatabase().then(() => {
  server.listen(PORT, HOST, () => console.log(`ChatApp is running at http://localhost:${PORT} (LAN: http://<PC-IP>:${PORT})`));
}).catch(async error => {
  console.error("Database initialization failed", error);
  if (pool) await pool.end();
  process.exitCode = 1;
});
