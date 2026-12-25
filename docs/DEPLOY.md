# Deploying on Render (free plan)

1. **Get an AI key.** Google AI Studio (aistudio.google.com) and Groq (console.groq.com) both offer free API keys. Use both if you can: when one runs out, the app moves to the other.
2. **Put the code on GitHub.** Create an empty repository, then in this folder:
   ```bash
   git remote add origin https://github.com/YOU/krikbuzz-live.git
   git push -u origin main
   ```
3. **Create the services.** In Render: New, Blueprint, choose the repository. `render.yaml` sets up the web app, Postgres and Redis. Fill in `ADMIN_EMAIL`, `ADMIN_PASSWORD` and your AI keys when asked.
4. **Keep it awake.** A free Render service sleeps after 15 minutes without traffic, and then the match stops and the first visitor waits about a minute. Add a free uptime monitor (UptimeRobot, for example) that opens `https://your-app.onrender.com/api/health` every 5 minutes. A paid instance avoids this.
5. **Check the live link** from your own machine:
   ```bash
   npm run smoke -- https://your-app.onrender.com
   npm run loadtest -- https://your-app.onrender.com 50 30
   ```
   In the smoke test, `ask` should show `[ai]` and commentary should show `[ai]`. If they show `[rules]` or `[template]`, the key is missing or out of quota: the Render log has a line starting `llm`.
6. **Submit** the link, the repository and the admin login.

Render's free Postgres expires 30 days after it is created, so check the date against the judging schedule.

## Running two instances

Anything that runs the `Dockerfile` works. Give each instance the same `DATABASE_URL`, `REDIS_URL` and `JWT_SECRET`. Only one bowls at a time; if it dies, another takes over within about five seconds. To show it locally: `docker compose up --build`, then `npm run loadtest -- http://localhost:3001,http://localhost:3002 200 30`.
