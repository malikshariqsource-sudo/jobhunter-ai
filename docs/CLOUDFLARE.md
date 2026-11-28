# Deploy JobHunter from GitHub to Cloudflare Workers

The Cloudflare build serves the mobile dashboard, APIs, and PDF downloads from one origin. It verifies Google sign-in with the `openid` and `email` scopes. Each applicant workspace uses the verified Google subject as its account identifier. Daily processing uses the existing authenticated scheduler endpoint.

## Provision the Worker and its database

1. Sign in to the Crownix Cloudflare account, choose its `workers.dev` subdomain, and create a D1 database named `jobhunter-ai`. [Cloudflare subdomains](https://developers.cloudflare.com/workers/configuration/routing/workers-dev/) · [D1 setup](https://developers.cloudflare.com/d1/get-started/)
2. Copy `wrangler.example.jsonc` to the checkout's `wrangler.jsonc`. Set the exact Worker origin in `JH_PUBLIC_ORIGIN` with no trailing slash and replace the sample database ID with the new database UUID. Build with Node 24. The Wrangler entry point is `dist/cloudflare/index.js`.
3. Apply the database migrations, deploy the Worker, and verify that the public jobs and source directory load on the assigned HTTPS origin.

   ```sh
   npm ci
   npm run build
   npm test
   npx wrangler d1 migrations apply jobhunter-ai --remote
   npx wrangler deploy
   ```

4. To enable automatic deployments from the repository, connect the existing Worker to GitHub after the first deployment. Make the Worker configuration available to Workers Builds with the actual non-secret origin and database UUID. Keep all credentials in secret bindings. [Workers Builds](https://developers.cloudflare.com/workers/ci-cd/builds/)

## Connect Google sign-in and scheduling

- Create a Google OAuth **Web application** client for basic sign-in. Use a separate Google project from the restricted Gmail integration. Register the exact public origin followed by `/auth/google/callback`. Store the client ID and secret in the Worker as `JH_LOGIN_CLIENT_ID` and `JH_LOGIN_CLIENT_SECRET`. [Google OpenID Connect](https://developers.google.com/identity/openid-connect/openid-connect)
- Set `JH_CV_KEY` to a securely generated 32-byte key in base64. Keep the key stable across deployments. Store it in Cloudflare Worker secrets.
- Set a separate high-entropy `JH_CRON_TOKEN` Worker secret. Set the same value in the GitHub Actions secret `JOBHUNTER_CRON_TOKEN` and set the repository variable `JOBHUNTER_ORIGIN` to the Cloudflare origin. Run the existing **Run JobHunter daily** action once to verify authentication, queue processing, and a generated PDF. Its daily run is at 9 PM Pakistan time. This workflow drains queued accounts, so a separate Worker cron is unnecessary. [GitHub Actions secrets](https://docs.github.com/en/actions/how-tos/write-workflows/choose-what-workflows-do/use-secrets)
- Confirm trusted Google sign-in, two-account isolation, CV upload, pause and resume, and PDF download in the live deployment. Existing Gmail and employer delivery integrations require their own credentials and approved routes. [External integration setup](RELEASE-GATE.md)

## Public cutover

Keep the existing Site and its schedule available during acceptance testing. The Cloudflare database and Google sign-in create a new environment. Existing Sites identities and records require an explicit migration with verified ownership mapping and permission to transfer private records. Update the GitHub Pages share button to the Cloudflare address after live acceptance and a decision about existing users.
