# ChatApp

A WhatsApp-style chat app with user accounts, private one-to-one messaging, an offline
message outbox, delivery/read receipts, online status, voice and video calls (WebRTC),
and SQLite storage.

## Run locally

1. Install Node.js 22 or later.
2. Install dependencies:

   ```sh
   npm install
   ```

3. Set a `JWT_SECRET` environment variable, then start the app:

   ```sh
   npm start
   ```

4. Open http://localhost:3000. To test messaging, create accounts in two browsers or
   in a regular and an incognito window.

## Free deployment on Render

1. Connect the GitHub repository `jaiswalutkarsh2908-design/chatapp` to Render.
2. Select **New** → **Blueprint** and choose the repository.
3. Enter a Blueprint Name, such as `chatapp`, then apply the Blueprint.
   Render will create the web service from `render.yaml`.
4. When deployment finishes, share the HTTPS URL provided by Render.

Render's free service does not provide a persistent disk. This configuration stores the
database at `/tmp/chat.db`, so accounts and messages may be lost when the service restarts,
is redeployed, or its free instance is suspended. Use hosting with persistent storage if
you need chat history to be retained.

## Configure calls across networks (TURN)

For more reliable calls between different networks:

1. Create an account with a TURN provider and obtain its server URL and credentials.
2. Add `TURN_URL`, `TURN_USER`, and `TURN_PASS` as environment variables in Render.
   Separate multiple TURN URLs with commas.
