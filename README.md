# ChatApp (WhatsApp-style)

Features: account (username + password), private 1-to-1 chat, offline outbox (net aate hi send),
✓ / ✓✓ / blue tick, online status, voice + video call (WebRTC), SQLite database.

## Local chalane ke liye
    Node.js 22 ya usse naya version install karein
    npm install
    JWT_SECRET=koi-lamba-random-text npm start
Browser me http://localhost:3000 kholiye (do alag browser/incognito se do account bana ke test karein).

## Free internet deployment (Render)
1. GitHub repository ko Render se connect karein.
2. `New` → `Blueprint` kholkar repository `jaiswalutkarsh2908-design/chatapp` chunein.
3. Blueprint Name mein `chatapp` likhein, phir Apply karein. Render `render.yaml` se service banayega.
4. Deploy hone par Render ka HTTPS URL doston ko bhejein.

Free Render service persistent disk nahi deti. Is setup mein database `/tmp/chat.db` mein
rahega, isliye service restart, redeploy, ya free instance ke suspend hone ke baad accounts
aur messages mit sakte hain. Hamesha ke liye chat history rakhne ke liye persistent storage
wala paid hosting plan use karein.

## Calls har network par chalane ke liye (TURN)
1. metered.ca par free account banayein → TURN credentials lein.
2. Render me ye variables daalein: TURN_URL (comma se alag kar ke kai ho sakte hain), TURN_USER, TURN_PASS.
