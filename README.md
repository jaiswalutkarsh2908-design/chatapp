# ChatApp

A WhatsApp-style chat app with user accounts and profiles, private and group messaging,
replies/quotes, typing indicators, voice notes, image/file sharing, message edit/delete,
emoji reactions, in-chat search, dark/light theme toggle, delivery/read receipts, online
status, browser notifications, voice and video calls (WebRTC), and SQLite storage.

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

## Free deployment on Render

1. Connect the GitHub repository `jaiswalutkarsh2908-design/chatapp` to Render.
2. Select **New** → **Blueprint** and choose the repository.
3. Enter a Blueprint Name, such as `chatapp`, then apply the Blueprint.
   Render will create the web service from `render.yaml`.
4. When deployment finishes, share the HTTPS URL provided by Render.

Render's free service does not provide a persistent disk. This configuration stores the
database at `/tmp/chat.db` and uploaded files in the service filesystem. Accounts, messages,
groups, profile photos, and attachments may be lost when the service restarts, is redeployed,
or its free instance is suspended. Use hosting with persistent storage if you need chat
history and files to be retained.

The free deployment runs as one service instance and has no guaranteed concurrent-user
capacity. It is intended for testing and small communities; reliably supporting larger
crowds requires paid hosting, a shared database, and a shared Socket.IO adapter.

## Configure calls across networks (TURN)

For more reliable calls between different networks:

1. Create an account with a TURN provider and obtain its server URL and credentials.
2. Add `TURN_URL`, `TURN_USER`, and `TURN_PASS` as environment variables in Render.
   Separate multiple TURN URLs with commas.
