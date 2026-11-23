# Project workflow

Jesse's standing instruction for this repository is to complete the release after making requested changes: validate, commit, push, and trigger the affected Cloudflare deployment without asking for another confirmation. This authorization applies to future changes in this project unless Jesse explicitly asks otherwise.

- Commit the intended changes and push to the configured Git remote and branch (currently `origin/main`).
- A successful GitHub push is not proof of a Cloudflare deployment. Explicitly deploy the affected service after the push.
- For changes under `kanban/`, deploy the `jessearmenio-kb` Worker using `wrangler deploy --config kanban/wrangler.toml` from the repository root. It serves `/kb` and `/kb/*` and embeds `kanban/board.html`.
- For the main website and its asset configuration, deploy `jessearmenio-prod` using `wrangler deploy --config wrangler.toml` from the repository root.
- Deploy both services when a change affects both. The main website excludes `kanban/` through `.assetsignore`, so deploying the main website does not deploy Kanban.
- Keep ignored local Worker directories and development files out of the main website upload with `.assetsignore`; Git ignore rules alone do not exclude Cloudflare assets.
- Use the available installed or cached Wrangler CLI. Confirm the pushed commit and successful Cloudflare deployment before reporting completion; report any blocker precisely.

Keep this instruction file excluded from public static assets through `.assetsignore`.
