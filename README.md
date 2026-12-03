# ChatApp (WhatsApp-style)

Features: account (username + password), private 1-to-1 chat, offline outbox (net aate hi send),
✓ / ✓✓ / blue tick, online status, voice + video call (WebRTC), SQLite database.

## Local chalane ke liye
    Node.js 22 ya usse naya version install karein
    npm install
    JWT_SECRET=koi-lamba-random-text npm start
Browser me http://localhost:3000 kholiye (do alag browser/incognito se do account bana ke test karein).

## Internet par daalna (Render.com — sabse aasaan)
1. Is folder ko GitHub par upload karein.
2. Render.com → New → Web Service → apna repo chunein.
   Build Command: `npm install`   Start Command: `npm start`
3. Environment variables:
   - JWT_SECRET = koi bhi lamba random text
   - DB_PATH = /data/chat.db
4. Disks → Add Disk → Mount Path `/data` (bina disk ke redeploy par data ud jayega).
5. Deploy ke baad aapko https://aapka-app.onrender.com milega. Ye link doston ko bhejein.

## Calls har network par chalane ke liye (TURN)
1. metered.ca par free account banayein → TURN credentials lein.
2. Render me ye variables daalein: TURN_URL (comma se alag kar ke kai ho sakte hain), TURN_USER, TURN_PASS.
