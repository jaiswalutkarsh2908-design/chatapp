const express = require("express"), http = require("http"), path = require("path");
const { Server } = require("socket.io"), { DatabaseSync: Database } = require("node:sqlite");
const bcrypt = require("bcryptjs"), jwt = require("jsonwebtoken");

const PORT = process.env.PORT || 3000;
const HOST = process.env.HOST || "0.0.0.0";
const SECRET = process.env.JWT_SECRET || "dev-only-change-me";
if (!process.env.JWT_SECRET) console.warn("WARNING: Set JWT_SECRET before deploying to production.");

const db = new Database(process.env.DB_PATH || "chat.db");
db.exec(`
CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT UNIQUE NOT NULL, name TEXT NOT NULL, hash TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS messages(id TEXT PRIMARY KEY, from_id INTEGER NOT NULL, to_id INTEGER NOT NULL, text TEXT NOT NULL, ts INTEGER NOT NULL, status TEXT NOT NULL, upd INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS idx_upd ON messages(upd);
CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v INTEGER);
INSERT OR IGNORE INTO meta VALUES('seq', 0);`);
const bump = () => { db.prepare("UPDATE meta SET v=v+1 WHERE k='seq'").run(); return Number(db.prepare("SELECT v FROM meta WHERE k='seq'").get().v); };
const getMsg = id => db.prepare("SELECT * FROM messages WHERE id=?").get(id);

const app = express();
app.use(express.json({ limit: "20kb" }));
app.use(express.static(path.join(__dirname, "public")));

app.get("/health", (req, res) => res.status(200).json({ ok: true }));

// simple login rate limit (per IP)
const tries = new Map();
const limited = (req, res, next) => {
  const k = req.ip, now = Date.now(), t = (tries.get(k) || []).filter(x => now - x < 600000);
  if (t.length >= 20) return res.status(429).json({ error: "Too many attempts. Please try again in 10 minutes." });
  t.push(now); tries.set(k, t); next();
};
const sign = u => jwt.sign({ id: u.id }, SECRET, { expiresIn: "60d" });
const pub = u => ({ id: u.id, username: u.username, name: u.name });
const auth = (req, res, next) => {
  try { req.uid = jwt.verify((req.headers.authorization || "").replace("Bearer ", ""), SECRET).id; next(); }
  catch (e) { res.status(401).json({ error: "Please log in to continue." }); }
};

app.post("/api/register", limited, (req, res) => {
  const { username, name, password } = req.body || {};
  const un = String(username || "").trim().toLowerCase();
  if (!/^[a-z0-9_.+-]{3,30}$/.test(un)) return res.status(400).json({ error: "Username must be 3–30 characters (a–z, 0–9, _, ., +, -)." });
  if (String(password || "").length < 6) return res.status(400).json({ error: "Password must be at least 6 characters long." });
  if (!String(name || "").trim()) return res.status(400).json({ error: "Please enter your name." });
  if (db.prepare("SELECT 1 FROM users WHERE username=?").get(un)) return res.status(409).json({ error: "That username is already taken." });
  const r = db.prepare("INSERT INTO users(username,name,hash) VALUES(?,?,?)").run(un, String(name).trim().slice(0, 40), bcrypt.hashSync(password, 10));
  const u = db.prepare("SELECT * FROM users WHERE id=?").get(r.lastInsertRowid);
  res.json({ token: sign(u), user: pub(u) });
});
app.post("/api/login", limited, (req, res) => {
  const { username, password } = req.body || {};
  const u = db.prepare("SELECT * FROM users WHERE username=?").get(String(username || "").trim().toLowerCase());
  if (!u || !bcrypt.compareSync(String(password || ""), u.hash)) return res.status(401).json({ error: "Incorrect username or password." });
  res.json({ token: sign(u), user: pub(u) });
});
app.get("/api/users", auth, (req, res) => {
  if (req.query.ids) {
    const ids = String(req.query.ids).split(",").map(Number).filter(Number.isInteger).slice(0, 100);
    return res.json(ids.map(i => db.prepare("SELECT id,username,name FROM users WHERE id=?").get(i)).filter(Boolean));
  }
  const q = String(req.query.q || "").trim().toLowerCase().replace(/[%_]/g, "");
  if (q.length < 2) return res.json([]);
  res.json(db.prepare("SELECT id,username,name FROM users WHERE (username LIKE ? OR lower(name) LIKE ?) AND id!=? LIMIT 20").all(q + "%", "%" + q + "%", req.uid));
});
app.get("/api/ice", auth, (req, res) => {
  const s = [{ urls: "stun:stun.l.google.com:19302" }];
  if (process.env.TURN_URL) s.push({ urls: process.env.TURN_URL.split(","), username: process.env.TURN_USER, credential: process.env.TURN_PASS });
  res.json(s);
});

const server = http.createServer(app);
const io = new Server(server);
io.use((s, next) => {
  try { s.uid = jwt.verify(s.handshake.auth.token, SECRET).id; next(); } catch (e) { next(new Error("auth")); }
});
const isOn = id => (io.sockets.adapter.rooms.get("u:" + id) || { size: 0 }).size > 0;
const push = row => { io.to("u:" + row.from_id).to("u:" + row.to_id).emit("msg", row); };

io.on("connection", s => {
  const me = s.uid;
  s.join("u:" + me);
  s.emit("online", [...new Set([...io.sockets.sockets.values()].map(x => x.uid))]);
  s.broadcast.emit("pres", { id: me, on: true });

  s.on("sync", (since, cb) => {
    if (typeof cb !== "function") return;
    cb(db.prepare("SELECT * FROM messages WHERE (from_id=? OR to_id=?) AND upd>? ORDER BY upd LIMIT 2000").all(me, me, Number(since) || 0));
  });
  s.on("msg", (m, cb) => {
    cb = typeof cb === "function" ? cb : () => {};
    if (!m || typeof m.id !== "string" || m.id.length > 64 || !Number.isInteger(m.to) || typeof m.text !== "string") return cb({ ok: false });
    const text = m.text.trim().slice(0, 4000);
    if (!text) return cb({ ok: false });
    const dup = getMsg(m.id);
    if (dup) return cb({ ok: dup.from_id === me, row: dup });   // Retries do not create duplicate messages.
    if (!db.prepare("SELECT 1 FROM users WHERE id=?").get(m.to)) return cb({ ok: false });
    db.prepare("INSERT INTO messages VALUES(?,?,?,?,?,?,?)").run(m.id, me, m.to, text, Date.now(), "sent", bump());
    const row = getMsg(m.id);
    push(row); cb({ ok: true, row });
  });
  s.on("status", (d) => {
    if (!d || !Array.isArray(d.ids) || !["delivered", "read"].includes(d.status)) return;
    for (const id of d.ids.slice(0, 200)) {
      const r = getMsg(String(id));
      if (!r || r.to_id !== me || r.status === "read" || r.status === d.status) continue;
      db.prepare("UPDATE messages SET status=?, upd=? WHERE id=?").run(d.status, bump(), r.id);
      push(getMsg(r.id));
    }
  });
  s.on("sig", d => { if (d && Number.isInteger(d.to)) io.to("u:" + d.to).emit("sig", { ...d, from: me }); });
  s.on("disconnect", () => { if (!isOn(me)) io.emit("pres", { id: me, on: false }); });
});

server.listen(PORT, HOST, () => console.log(`ChatApp is running at http://localhost:${PORT} (LAN: http://<PC-IP>:${PORT})`));
