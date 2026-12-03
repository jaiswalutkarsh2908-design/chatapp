# ChatApp

A WhatsApp-style chat app with user accounts and profiles, private and group messaging,
replies/quotes, typing indicators, voice notes, image/file sharing, message edit/delete,
emoji reactions, in-chat search, dark/light theme toggle, delivery/read receipts, online
status, browser notifications, voice and video calls (WebRTC), and SQLite or hosted
PostgreSQL storage.

Attachments are limited to 15 MB. Supported types include images, selected audio/video
formats, PDF, and plain text. Profile photos are limited to 2 MB. Browser notifications
work while the website is open in a browser; they are not delivered after the browser is
closed.

This app does not provide WhatsApp's end-to-end encryption. Messages and files are
available to the server operator; do not use it for sensitive conversations.

## Use the chat features

- Both people must create accounts on the same deployed website. Search for the other
  person's username and select the result to start a private chat.
- Use **👥+** to create a group. Enter a group name and comma-separated usernames.
  The group creator can add more members; members can leave from the group chat.
- Use **📎** in a chat to attach a supported photo or file.
- Use **⚙** to update your name, profile photo, and About text.
- Use **Edit** or **Delete** below your own messages. Messages can be deleted for
  everyone within 15 minutes. Tap an emoji below any message to react.
- Allow browser notifications with **🔔**. Notifications are shown only while the
  website remains open in a browser.

## Run locally

1. Install Node.js 22 or later.
2. Install dependencies:

   ```sh
   npm install
   ```

3. Set a `JWT_SECRET` environment variable, then start the app. In PowerShell:

   ```sh
   $env:JWT_SECRET = "replace-with-a-long-random-secret"
   npm start
   ```

4. Open http://localhost:3000. To test messaging, create accounts in two browsers or
   in a regular and an incognito window.

## Persistent database

The app uses its local SQLite database when `DATABASE_URL` is unset. To keep accounts,
messages, groups, and attachments across restarts, set `DATABASE_URL` to a PostgreSQL
connection string from a hosted provider. The app creates and updates its PostgreSQL
tables on startup. Add the connection string as a secret environment variable in Render;
do not commit it to the repository. In PostgreSQL mode, attachment contents are stored
in the database instead of the service's temporary filesystem.

Switching from SQLite to PostgreSQL does not copy existing records automatically. To copy
an existing local `chat.db` after the hosted service has initialized its PostgreSQL schema,
set `DATABASE_URL` locally to the same secret value used by the service, then run:

```powershell
node scripts/migrate-sqlite-to-postgres.js "C:\path\to\chat.db"
```

The migration copies records and attachment bytes in a transaction, and can be safely
rerun. Keep the original SQLite file as a backup until you confirm the imported accounts
and chats work.

## Free deployment on Render

1. Connect the GitHub repository `jaiswalutkarsh2908-design/chatapp` to Render.
2. Select **New** → **Blueprint** and choose the repository.
3. Enter a Blueprint Name, such as `chatapp`, then apply the Blueprint.
   Render will create the web service from `render.yaml`.
4. When deployment finishes, share the HTTPS URL provided by Render.

Without `DATABASE_URL`, the free service stores SQLite at `/tmp/chat.db`; records may be
lost when the service restarts, is redeployed, or its free instance is suspended. For
persistent records, create a hosted PostgreSQL database and set `DATABASE_URL` in the
service's environment. Check the provider's current free-tier quotas and backup policy.
PostgreSQL mode stores uploaded files in the database; without it, uploads remain in
`/tmp/uploads` and may be lost after a restart or redeploy.

The free deployment runs as one service instance and has no guaranteed concurrent-user
capacity. It is intended for testing and small communities; reliably supporting larger
crowds requires paid hosting, a shared database, and a shared Socket.IO adapter.

## Configure calls across networks (TURN)

For more reliable calls between different networks:

1. Create an account with a TURN provider and obtain its server URL and credentials.
2. Add `TURN_URL`, `TURN_USER`, and `TURN_PASS` as environment variables in Render.
   Separate multiple TURN URLs with commas.
