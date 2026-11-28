# JobHunter AI for mobile browsers

**Powered by Crownix Technologies**

The hosted application runs independently of the Windows edition. Candidates can browse current employer openings, filter by role, location and remote work, and select **Upload CV and start search** to turn on daily matching in one step. JobHunter uses evidence in the CV to pick a search role. Preferences can refine the search later. The candidate can pause or select **I’ve been hired** to end automation.

JobHunter can prepare cover letters for verified employer listings, import alerts and replies from connected Gmail, and submit eligible applications to employer-authorized Greenhouse and Ashby boards. It can also email the original CV and a cover-letter message from the candidate's Gmail account when a verified vacancy explicitly asks for a CV by email to an approved employer address. Candidate consent to send a CV is separate from starting the search. The tracker and daily PDF show the application method, recruiter replies, and any delivery that needs verification.

## Build

```sh
npm ci
npm run build
npm test
```

The build produces a Worker ES module at `dist/server/index.js`. Apply the schema in `drizzle/` before using the Worker. Configure `JH_CV_KEY` with a 32-byte base64 AES key in the hosting provider's secret store and retain it across redeploys. Extracted CV text is encrypted. Retaining an encrypted original file for eligible submissions is a separate candidate choice.

For Sites hosting, copy `.openai/hosting.example.json` to `.openai/hosting.json` and add the destination project's `project_id` before building for deployment. The source archive uses the example for local builds.

The GitHub Actions scheduler and the UiPath cloud scheduler call the same protected queue endpoint. Day boundaries for reports are Asia/Karachi. Use the [release gate](docs/RELEASE-GATE.md) to configure and validate the real integrations before a GitHub release.

**My tracker** shows scheduler contact, run progress, actions that need review, recruiter replies and the latest PDF. Candidates can separately opt into getting their scheduled PDF and important reply highlights at their authorized Gmail address.

Daily automation can continue sending eligible new applications until the candidate pauses or selects **I’ve been hired**. The tracker categorizes phone screens, interviews and cancellations, assessments, selection or shortlist notices, offers, and rejections. It lists future interview times from explicit timestamps with a timezone and inline UTC calendar invitations in labeled Gmail messages. A shortlist notice or offer leaves daily automation active until the candidate confirms employment.

For email applications, the publisher first verifies employer mailboxes and configures `JH_EMAIL_APPLICATION_ROUTES`. The candidate uploads and retains an encrypted CV attachment, saves the email-application opt-in under **My profile**, and selects **Allow Gmail sending**. Form and email attempts share the same daily limit. Search and matching are available without Gmail sending access.

See the [QA results](docs/QA-RESULTS.md) for completed checks and live acceptance requirements.

## Integrations

Public job discovery uses company-backed Greenhouse, Lever, Ashby and SmartRecruiters listing APIs. A contracted web index can bring recognized job URLs from additional platforms into the in-app matches. Indeed's official partner widget can display live search results directly on the jobs page after Indeed approves the placement and market. The [integration matrix](docs/RELEASE-GATE.md#supported-sources-and-applications) describes provider access and application coverage. The hosted phone application has no dependency on the candidate's PC.

Use the **Source** filter to browse Indeed, LinkedIn, Glassdoor, Rozee.pk, Mustakbil, company career sites, and Google leads. For Google leads, create a Google Alert for a role and location, choose **RSS feed** under **Deliver to**, and paste the feed address in **My profile → Google Alerts feed**. JobHunter imports recognized vacancies on daily runs, and candidates can also check the feed on demand. Keep the feed link private. A connected Gmail recruitment label can also supply Google alerts when Gmail is enabled. The search page links to the live Google Jobs panel. A licensed independent index can discover additional company listings automatically. Imported and indexed leads need the candidate to open the listing and confirm availability. Employer feeds can back an automatic application when that board or its published hiring address is authorized.

On **Jobs**, signed-in candidates can select **Refresh my matches** to check employer feeds and rescore the current CV. The public feed cache lasts five minutes. A signed-in refresh can recheck a feed after one minute. An open jobs or tracker tab checks for updates every 45 seconds when idle. Automatic form and HR email controls are under **My profile → Automatic applications**. The form shows the setup each delivery channel requires.

The public privacy policy is at `/privacy`. **My profile → Delete my workspace** removes the stored CV, preferences, jobs, recruiter records and reports after the candidate confirms. It also stops daily processing for that workspace.

## GitHub

Upload the source ZIP contents to a repository you control. The included verification workflow builds and tests the Worker on pushes and pull requests. Use the [Cloudflare deployment guide](docs/CLOUDFLARE.md) for a standalone Worker with private D1 storage and Google sign-in. The daily GitHub Actions workflow runs when a publisher sets `JOBHUNTER_ORIGIN` and `JOBHUNTER_CRON_TOKEN`. Keep one active daily schedule for a deployed workspace.

To publish the project page, open **Settings → Pages** in GitHub. Select **Deploy from a branch** and choose the default branch and **/docs**. The project page opens the live JobHunter app. Sign-in, CV storage, scheduling and PDFs run on the Worker host.
