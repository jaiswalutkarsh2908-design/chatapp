const express = require("express"), http = require("http"), path = require("path"), fs = require("fs"), crypto = require("crypto");
const { Server } = require("socket.io"), { DatabaseSync: Database } = require("node:sqlite");
const bcrypt = require("bcryptjs"), jwt = require("jsonwebtoken"), multer = require("multer");

const PORT = process.env.PORT || 3000;
const HOST = process.env.HOST || "0.0.0.0";
const SECRET = process.env.JWT_SECRET || "dev-only-change-me";
if (!process.env.JWT_SECRET) console.warn("WARNING: Set JWT_SECRET before deploying to production.");

const dbPath = path.resolve(process.env.DB_PATH || path.join(__dirname, "chat.db"));
const db = new Database(dbPath);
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
CREATE TABLE IF NOT EXISTS reactions(message_id TEXT NOT NULL, user_id INTEGER NOT NULL, emoji TEXT NOT NULL, PRIMARY KEY(message_id,user_id,emoji));
INSERT OR IGNORE INTO meta VALUES('seq', 0);`);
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
CREATE INDEX IF NOT EXISTS idx_group_upd ON messages(group_id,upd);
CREATE INDEX IF NOT EXISTS idx_messages_from_upd ON messages(from_id,upd);
CREATE INDEX IF NOT EXISTS idx_messages_to_upd ON messages(to_id,upd);
CREATE INDEX IF NOT EXISTS idx_messages_group_ts ON messages(group_id,ts);
CREATE INDEX IF NOT EXISTS idx_group_members_user ON group_members(user_id,group_id);
`);

const bump = () => { db.prepare("UPDATE meta SET v=v+1 WHERE k='seq'").run(); return Number(db.prepare("SELECT v FROM meta WHERE k='seq'").get().v); };
const getMsg = id => db.prepare(`
SELECT m.*,a.filename AS file_name,a.mime AS file_mime,a.size AS file_size
FROM messages m LEFT JOIN attachments a ON a.id=m.file_id WHERE m.id=?`).get(id);
const pub = u => u && ({ id: u.id, username: u.username, name: u.name, about: u.about || "", avatarId: u.avatar_id || null });
const userById = id => db.prepare("SELECT id,username,name,about,avatar_id FROM users WHERE id=?").get(id);
const member = (groupId, userId) => !!db.prepare("SELECT 1 FROM group_members WHERE group_id=? AND user_id=?").get(groupId, userId);
const reactionRows = (messageId, uid) => db.prepare(`
SELECT emoji, COUNT(*) AS count, MAX(CASE WHEN user_id=? THEN 1 ELSE 0 END) AS mine
FROM reactions WHERE message_id=? GROUP BY emoji`).all(uid, messageId).map(r => ({ emoji: r.emoji, count: r.count, mine: !!r.mine }));
const replyPreview = replyId => {
  if (!replyId) return null;
  const r = db.prepare(`
    SELECT m.id,m.from_id,m.text,m.deleted_at,a.filename AS file_name
    FROM messages m LEFT JOIN attachments a ON a.id=m.file_id WHERE m.id=?`).get(replyId);
  return r ? { id: r.id, from_id: r.from_id, text: r.deleted_at ? "" : r.text, file_name: r.deleted_at ? null : r.file_name, deleted_at: r.deleted_at } : null;
};
const forUser = (row, uid) => ({
  ...row,
  ...(row.file_id ? db.prepare("SELECT filename AS file_name,mime AS file_mime,size AS file_size FROM attachments WHERE id=?").get(row.file_id) : {}),
  reactions: reactionRows(row.id, uid),
  reply: replyPreview(row.reply_to)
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
app.get("/health", (req, res) => res.status(200).json({ ok: true }));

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
const saveAttachment = (file, uid) => {
  const id = crypto.randomUUID();
  db.prepare("INSERT INTO attachments(id,owner_id,filename,mime,size,disk_name,created_at) VALUES(?,?,?,?,?,?,?)")
    .run(id, uid, String(file.originalname || "attachment").replace(/[\\/\0-\x1f\x7f]/g, "_").slice(0, 180) || "attachment", file.mimetype, file.size, file.filename, Date.now());
  return id;
};
const cleanupUnusedAttachment = id => {
  if (!id) return;
  const stillUsed = db.prepare("SELECT 1 FROM messages WHERE file_id=? UNION SELECT 1 FROM users WHERE avatar_id=? LIMIT 1").get(id, id);
  if (stillUsed) return;
  const att = db.prepare("SELECT disk_name FROM attachments WHERE id=?").get(id);
  if (att) {
    fs.unlink(path.join(uploadDir, att.disk_name), () => {});
    db.prepare("DELETE FROM attachments WHERE id=?").run(id);
  }
};

app.post("/api/register", limited, (req, res) => {
  const { username, name, password } = req.body || {};
  const un = String(username || "").trim().toLowerCase();
  if (!/^[a-z0-9_.+-]{3,30}$/.test(un)) return res.status(400).json({ error: "Username must be 3–30 characters (a–z, 0–9, _, ., +, -)." });
  if (String(password || "").length < 6) return res.status(400).json({ error: "Password must be at least 6 characters long." });
  if (!String(name || "").trim()) return res.status(400).json({ error: "Please enter your name." });
  if (db.prepare("SELECT 1 FROM users WHERE username=?").get(un)) return res.status(409).json({ error: "That username is already taken." });
  const r = db.prepare("INSERT INTO users(username,name,hash) VALUES(?,?,?)").run(un, String(name).trim().slice(0, 40), bcrypt.hashSync(password, 10));
  const u = userById(r.lastInsertRowid);
  res.json({ token: sign(db.prepare("SELECT * FROM users WHERE id=?").get(u.id)), user: pub(u) });
});
app.post("/api/login", limited, (req, res) => {
  const { username, password } = req.body || {};
  const u = db.prepare("SELECT * FROM users WHERE username=?").get(String(username || "").trim().toLowerCase());
  if (!u || !bcrypt.compareSync(String(password || ""), u.hash)) return res.status(401).json({ error: "Incorrect username or password." });
  res.json({ token: sign(u), user: pub(u) });
});
app.get("/api/me", auth, (req, res) => {
  const u = userById(req.uid);
  if (!u) return res.status(404).json({ error: "Account not found." });
  res.json(pub(u));
});
app.patch("/api/me", auth, (req, res) => {
  const body = req.body || {}, name = String(body.name || "").trim(), about = String(body.about || "").trim();
  if (!name || name.length > 40) return res.status(400).json({ error: "Name must be between 1 and 40 characters." });
  if (about.length > 140) return res.status(400).json({ error: "About must be 140 characters or fewer." });
  db.prepare("UPDATE users SET name=?,about=? WHERE id=?").run(name, about, req.uid);
  const profile = pub(userById(req.uid));
  io.emit("profileChanged", profile);
  res.json(profile);
});
app.post("/api/me/avatar", auth, saveUpload, (req, res) => {
  if (!req.file) return res.status(400).json({ error: "Choose an image to upload." });
  if (!req.file.mimetype.startsWith("image/") || req.file.size > 2 * 1024 * 1024) {
    fs.unlinkSync(req.file.path);
    return res.status(400).json({ error: "Profile photos must be images up to 2 MB." });
  }
  const prev = db.prepare("SELECT avatar_id FROM users WHERE id=?").get(req.uid);
  const id = saveAttachment(req.file, req.uid);
  db.prepare("UPDATE users SET avatar_id=? WHERE id=?").run(id, req.uid);
  if (prev && prev.avatar_id && prev.avatar_id !== id) cleanupUnusedAttachment(prev.avatar_id);
  const profile = pub(userById(req.uid));
  io.emit("profileChanged", profile);
  res.json(profile);
});
app.get("/api/users", auth, (req, res) => {
  if (req.query.ids) {
    const ids = String(req.query.ids).split(",").map(Number).filter(Number.isInteger).slice(0, 100);
    return res.json(ids.map(userById).filter(Boolean).map(pub));
  }
  const q = String(req.query.q || "").trim().toLowerCase().replace(/[%_]/g, "");
  if (q.length < 2) return res.json([]);
  res.json(db.prepare("SELECT id,username,name,about,avatar_id FROM users WHERE (username LIKE ? OR lower(name) LIKE ?) AND id!=? LIMIT 20").all(q + "%", "%" + q + "%", req.uid).map(pub));
});

const groupInfo = id => {
  const group = db.prepare("SELECT id,name,created_by,created_at FROM groups WHERE id=?").get(id);
  if (!group) return null;
  group.members = db.prepare(`
    SELECT u.id,u.username,u.name,u.about,u.avatar_id,m.role
    FROM group_members m JOIN users u ON u.id=m.user_id WHERE m.group_id=? ORDER BY m.joined_at`).all(id).map(u => ({ ...pub(u), role: u.role }));
  return group;
};
app.get("/api/groups", auth, (req, res) => {
  const rows = db.prepare("SELECT g.id FROM groups g JOIN group_members m ON m.group_id=g.id WHERE m.user_id=? ORDER BY g.created_at DESC").all(req.uid);
  res.json(rows.map(g => groupInfo(g.id)));
});
app.post("/api/groups", auth, (req, res) => {
  const body = req.body || {}, name = String(body.name || "").trim(), handles = Array.isArray(body.members) ? body.members : [];
  if (!name || name.length > 60) return res.status(400).json({ error: "Group name must be between 1 and 60 characters." });
  const cleanHandles = [...new Set(handles.map(x => String(x).trim().replace(/^@/, "").toLowerCase()).filter(Boolean))];
  if (cleanHandles.length < 1 || cleanHandles.length > 49) return res.status(400).json({ error: "Add between 1 and 49 other members." });
  const users = cleanHandles.map(username => db.prepare("SELECT id FROM users WHERE username=?").get(username)).filter(Boolean);
  if (users.length !== cleanHandles.length) {
    return res.status(400).json({ error: "One or more usernames were not found. Check the names and try again." });
  }
  if (users.some(u => u.id === req.uid)) return res.status(400).json({ error: "You are already included in the group." });
  const r = db.prepare("INSERT INTO groups(name,created_by,created_at) VALUES(?,?,?)").run(name, req.uid, Date.now());
  const add = db.prepare("INSERT INTO group_members(group_id,user_id,role,joined_at) VALUES(?,?,?,?)");
  add.run(r.lastInsertRowid, req.uid, "admin", Date.now());
  users.forEach(u => add.run(r.lastInsertRowid, u.id, "member", Date.now()));
  notifyGroup(r.lastInsertRowid);
  res.status(201).json(groupInfo(r.lastInsertRowid));
});
app.get("/api/groups/:id/messages", auth, (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || !member(id, req.uid)) return res.status(403).json({ error: "You are not a member of this group." });
  const rows = db.prepare("SELECT * FROM messages WHERE group_id=? ORDER BY ts DESC LIMIT 200").all(id).reverse();
  res.json(rows.map(r => forUser(r, req.uid)));
});
app.post("/api/groups/:id/members", auth, (req, res) => {
  const id = Number(req.params.id), body = req.body || {}, user = db.prepare("SELECT id FROM users WHERE username=?").get(String(body.username || "").trim().replace(/^@/, "").toLowerCase());
  const current = db.prepare("SELECT role FROM group_members WHERE group_id=? AND user_id=?").get(id, req.uid);
  if (!current) return res.status(403).json({ error: "You are not a member of this group." });
  if (current.role !== "admin") return res.status(403).json({ error: "Only a group admin can add members." });
  if (!user) return res.status(404).json({ error: "Username not found." });
  if (member(id, user.id)) return res.status(409).json({ error: "That user is already in this group." });
  if (db.prepare("SELECT COUNT(*) AS n FROM group_members WHERE group_id=?").get(id).n >= 50) return res.status(400).json({ error: "Groups can have up to 50 members." });
  db.prepare("INSERT OR IGNORE INTO group_members(group_id,user_id,role,joined_at) VALUES(?,?,?,?)").run(id, user.id, "member", Date.now());
  notifyGroup(id);
  res.json(groupInfo(id));
});
app.delete("/api/groups/:id/members/me", auth, (req, res) => {
  const id = Number(req.params.id);
  const current = db.prepare("SELECT role FROM group_members WHERE group_id=? AND user_id=?").get(id, req.uid);
  if (!current) return res.status(404).json({ error: "You are not a member of this group." });
  db.prepare("DELETE FROM group_members WHERE group_id=? AND user_id=?").run(id, req.uid);
  const nextAdmin = db.prepare("SELECT user_id FROM group_members WHERE group_id=? ORDER BY joined_at LIMIT 1").get(id);
  if (nextAdmin && current.role === "admin") db.prepare("UPDATE group_members SET role='admin' WHERE group_id=? AND user_id=?").run(id, nextAdmin.user_id);
  if (!nextAdmin) db.prepare("DELETE FROM groups WHERE id=?").run(id);
  notifyGroup(id);
  io.to("u:" + req.uid).emit("groupsChanged");
  res.status(204).end();
});
app.delete("/api/groups/:id/members/:userId", auth, (req, res) => {
  const id = Number(req.params.id), targetId = Number(req.params.userId);
  if (!Number.isInteger(targetId)) return res.status(400).json({ error: "Invalid member." });
  const current = db.prepare("SELECT role FROM group_members WHERE group_id=? AND user_id=?").get(id, req.uid);
  if (!current) return res.status(403).json({ error: "You are not a member of this group." });
  if (current.role !== "admin") return res.status(403).json({ error: "Only a group admin can remove members." });
  if (targetId === req.uid) return res.status(400).json({ error: "Use Leave group to remove yourself." });
  if (!member(id, targetId)) return res.status(404).json({ error: "User is not in this group." });
  db.prepare("DELETE FROM group_members WHERE group_id=? AND user_id=?").run(id, targetId);
  notifyGroup(id);
  io.to("u:" + targetId).emit("groupsChanged");
  res.json(groupInfo(id));
});

const canReadAttachment = (id, uid) => !!db.prepare(`
  SELECT 1 FROM attachments a WHERE a.id=? AND (
    a.owner_id=? OR EXISTS(SELECT 1 FROM users u WHERE u.avatar_id=a.id) OR EXISTS(
      SELECT 1 FROM messages m WHERE m.file_id=a.id AND
      (m.group_id IS NULL AND (m.from_id=? OR m.to_id=?) OR m.group_id IN
        (SELECT group_id FROM group_members WHERE user_id=?))
    )
  )`).get(id, uid, uid, uid, uid);
app.post("/api/uploads", auth, saveUpload, (req, res) => {
  if (!req.file) return res.status(400).json({ error: "Choose a file to upload." });
  const id = saveAttachment(req.file, req.uid);
  res.status(201).json({ id, name: path.basename(req.file.originalname).slice(0, 180), mime: req.file.mimetype, size: req.file.size });
});
app.get("/api/uploads/:id", auth, (req, res) => {
  if (!canReadAttachment(req.params.id, req.uid)) return res.status(404).json({ error: "File not found." });
  const file = db.prepare("SELECT * FROM attachments WHERE id=?").get(req.params.id);
  if (!file || !fs.existsSync(path.join(uploadDir, file.disk_name))) return res.status(404).json({ error: "File is no longer available." });
  res.set("X-Content-Type-Options", "nosniff");
  res.type(file.mime).set("Content-Disposition", `inline; filename*=UTF-8''${encodeURIComponent(file.filename)}`);
  res.sendFile(path.join(uploadDir, file.disk_name));
});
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
const notifyGroup = id => db.prepare("SELECT user_id FROM group_members WHERE group_id=?").all(id).forEach(({ user_id: uid }) => io.to("u:" + uid).emit("groupsChanged"));
const push = row => {
  if (row.group_id) {
    for (const { user_id: uid } of db.prepare("SELECT user_id FROM group_members WHERE group_id=?").all(row.group_id)) {
      io.to("u:" + uid).emit("msg", forUser(row, uid));
    }
  } else {
    io.to("u:" + row.from_id).emit("msg", forUser(row, row.from_id));
    if (row.to_id !== row.from_id) io.to("u:" + row.to_id).emit("msg", forUser(row, row.to_id));
  }
};
const messageRecipient = (message, uid) => message.group_id ? member(message.group_id, uid) : message.from_id === uid || message.to_id === uid;

io.on("connection", s => {
  const me = s.uid;
  s.join("u:" + me);
  s.emit("online", [...new Set([...io.sockets.sockets.values()].map(x => x.uid))]);
  s.broadcast.emit("pres", { id: me, on: true });

  s.on("sync", (since, cb) => {
    if (typeof cb !== "function") return;
    const rows = db.prepare(`
      SELECT * FROM messages
      WHERE ((group_id IS NULL AND (from_id=? OR to_id=?)) OR group_id IN
        (SELECT group_id FROM group_members WHERE user_id=?))
        AND upd>? ORDER BY upd LIMIT 2000`).all(me, me, me, Number(since) || 0);
    cb(rows.map(row => forUser(row, me)));
  });
  s.on("msg", (m, cb) => {
    cb = typeof cb === "function" ? cb : () => {};
    if (!m || typeof m.id !== "string" || m.id.length > 64 || typeof m.text !== "string" || (m.file_id && typeof m.file_id !== "string")) return cb({ ok: false });
    const text = m.text.trim().slice(0, 4000), groupId = m.group_id ? Number(m.group_id) : null, to = Number(m.to);
    if (!text && !m.file_id) return cb({ ok: false });
    const dup = getMsg(m.id);
    if (dup) return cb({ ok: dup.from_id === me, row: forUser(dup, me) });
    if (m.file_id && !db.prepare("SELECT 1 FROM attachments WHERE id=? AND owner_id=?").get(m.file_id, me)) return cb({ ok: false });
    if (groupId) {
      if (!member(groupId, me)) return cb({ ok: false });
    } else if (!Number.isInteger(to) || to === me || !db.prepare("SELECT 1 FROM users WHERE id=?").get(to)) return cb({ ok: false });
    let replyTo = m.reply_to && typeof m.reply_to === "string" && m.reply_to.length <= 64 ? m.reply_to : null;
    if (replyTo) {
      const ref = getMsg(replyTo);
      const sameConv = ref && (groupId ? ref.group_id === groupId : !ref.group_id && ((ref.from_id === me && ref.to_id === to) || (ref.from_id === to && ref.to_id === me)));
      if (!sameConv) replyTo = null;
    }
    db.prepare(`INSERT INTO messages(id,from_id,to_id,text,ts,status,upd,group_id,file_id,edited_at,deleted_at,reply_to)
      VALUES(?,?,?,?,?,?,?,?,?,NULL,NULL,?)`).run(m.id, me, groupId ? me : to, text, Date.now(), "sent", bump(), groupId, m.file_id || null, replyTo);
    const row = getMsg(m.id);
    push(row); cb({ ok: true, row: forUser(row, me) });
  });
  s.on("typing", d => {
    if (!d) return;
    const typing = !!d.typing;
    if (d.group_id) {
      const gid = Number(d.group_id);
      if (!Number.isInteger(gid) || !member(gid, me)) return;
      for (const { user_id: uid } of db.prepare("SELECT user_id FROM group_members WHERE group_id=? AND user_id!=?").all(gid, me)) {
        io.to("u:" + uid).emit("typing", { from: me, group_id: gid, typing });
      }
    } else if (Number.isInteger(d.to) && d.to !== me) {
      io.to("u:" + d.to).emit("typing", { from: me, typing });
    }
  });
  s.on("status", d => {
    if (!d || !Array.isArray(d.ids) || !["delivered", "read"].includes(d.status)) return;
    for (const id of d.ids.slice(0, 200)) {
      const r = getMsg(String(id));
      if (!r || r.group_id || r.to_id !== me || r.status === "read" || r.status === d.status) continue;
      db.prepare("UPDATE messages SET status=?, upd=? WHERE id=?").run(d.status, bump(), r.id);
      push(getMsg(r.id));
    }
  });
  s.on("edit", (d, cb) => {
    const r = d && getMsg(String(d.id)), text = String(d && d.text || "").trim();
    if (!r || r.from_id !== me || !messageRecipient(r, me) || r.deleted_at || !text || text.length > 4000) return cb && cb({ ok: false });
    db.prepare("UPDATE messages SET text=?,edited_at=?,upd=? WHERE id=?").run(text, Date.now(), bump(), r.id);
    const updated = getMsg(r.id); push(updated); if (cb) cb({ ok: true, row: forUser(updated, me) });
  });
  s.on("delete", (d, cb) => {
    const r = d && getMsg(String(d.id));
    if (!r || r.from_id !== me || !messageRecipient(r, me) || r.deleted_at) return cb && cb({ ok: false, error: "This message could not be deleted." });
    if (Date.now() - r.ts > 15 * 60 * 1000) return cb && cb({ ok: false, error: "Messages can only be deleted within 15 minutes." });
    const oldFileId = r.file_id;
    db.prepare("UPDATE messages SET text='',file_id=NULL,deleted_at=?,upd=? WHERE id=?").run(Date.now(), bump(), r.id);
    if (oldFileId) cleanupUnusedAttachment(oldFileId);
    const updated = getMsg(r.id); push(updated); if (cb) cb({ ok: true });
  });
  s.on("react", (d, cb) => {
    const r = d && getMsg(String(d.id)), emoji = String(d && d.emoji || "");
    if (!r || r.deleted_at || !messageRecipient(r, me) || !["👍", "❤️", "😂", "😮", "😢", "🙏"].includes(emoji)) return cb && cb({ ok: false });
    const existing = db.prepare("SELECT 1 FROM reactions WHERE message_id=? AND user_id=? AND emoji=?").get(r.id, me, emoji);
    if (existing) db.prepare("DELETE FROM reactions WHERE message_id=? AND user_id=? AND emoji=?").run(r.id, me, emoji);
    else db.prepare("INSERT INTO reactions(message_id,user_id,emoji) VALUES(?,?,?)").run(r.id, me, emoji);
    db.prepare("UPDATE messages SET upd=? WHERE id=?").run(bump(), r.id);
    push(getMsg(r.id)); if (cb) cb({ ok: true });
  });
  s.on("sig", d => {
    if (!d || !Number.isInteger(d.to) || d.to === me || typeof d.t !== "string") return;
    if (d.t === "offer" && !isOn(d.to)) return s.emit("sig", { t: "offline", from: d.to });
    io.to("u:" + d.to).emit("sig", { ...d, from: me });
  });
  s.on("disconnect", () => { if (!isOn(me)) io.emit("pres", { id: me, on: false }); });
});

server.listen(PORT, HOST, () => console.log(`ChatApp is running at http://localhost:${PORT} (LAN: http://<PC-IP>:${PORT})`));
