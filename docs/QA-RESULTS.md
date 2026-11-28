# Hosted release candidate QA

Checked on 28 November 2026, Pakistan time.

| Check | Result |
| --- | --- |
| Worker build and controlled tests | Nineteen tests passed. Checks covered source filters, current openings, pagination, CV extraction, compensation-aware matching, forms, authorized email, recruiter replies and scheduled reporting. |
| Privacy and data deletion | The privacy page is public. Controlled requests verified that workspace deletion requires confirmation and an authorized owner, waits for an active run to finish, removes the deleted workspace’s records, revokes Gmail access, and prevents an in-flight Gmail connection from recreating access. A second candidate’s data stayed intact. |
| Application delivery | Controlled Greenhouse and Ashby submissions returned receipts. Ashby required an authorized board, candidate opt-in and a retained CV attachment. Unanswered questions and an active candidate-data consent survey appeared in review. A timeout after sending created a verification item without a second submission. |
| Employer-requested email applications | In a controlled scheduled run, Gmail accepted a message with the verified sender, one approved recipient and the original synthetic CV attached. The test covered read-only grants, candidate consent, recipient and instruction validation, the shared form limit, an uncertain send that was never repeated, a recruiter reply without a Gmail label, and the report receipt. |
| Official Indeed publisher page | Tested the official placement markup, role and location attributes, sandboxed iframe and separation between the placement host and private workspace routes. Live widget rendering awaits Indeed-issued placement access. |
| Browser layout | Reviewed the redesigned desktop page and phone-size page. Phone search returned the expected filtered role and the CV and Gmail report controls appeared without horizontal overflow. The browser file picker stalled in this pass. The controlled upload test passed and an earlier browser pass completed a synthetic CV upload. |
| Scheduled PDF delivery | The controlled scheduler saved a PDF, reported its delivery stage while Gmail was processing it, emailed it to the same verified Gmail address, stored a receipt, and skipped a duplicate run. The attachment contained the expected recruiter update. |
| Continuous applications and interview tracking | A four-day simulation moved past an unsupported form and previously submitted jobs, processed a phone screen and rescheduling notice, preserved automation after selection and rejection, removed a canceled appointment, and stopped new applications when the candidate confirmed employment. The PDF contained the cancellation and rejection. |
| Indexed discovery | Controlled responses produced in-app links from LinkedIn, Indeed, Rozee.pk, Mustakbil, Glassdoor and an independent company career site. The test rejected closed vacancies and unrelated domains and verified that search sent the role without the CV or contact details. An on-demand refresh queried the selected platform, observed the per-account daily limit and kept its leads private. |
| Google leads and job alert links | Controlled alerts covered individual company listings, Workable and iCIMS career pages, Google Jobs detail links, and job links from Indeed, LinkedIn, Glassdoor and Rozee.pk. Tests checked canonical LinkedIn deduplication, rejected search pages used as vacancies, preserved Google provenance on an existing employer posting, and verified that imported leads stayed private. Google's live jobs panel opens through a separate link. |
| PDF layout | Rendered and inspected sample reports for alignment and section breaks. The email report showed the address, the Gmail message ID, a reply, and the recipient for a delivery requiring verification. |
| Current employer listings | Live read-only checks returned 319 Canonical postings from Greenhouse, 305 Palantir postings from Lever, 79 listed Ashby postings and five postings on the sampled Bosch SmartRecruiters page. The app can filter these further. |
| Job feed refresh | A controlled signed-in refresh retrieved a newly posted vacancy and reused the updated cache on an immediate repeat. The anonymous search retained its normal cache interval. Live read-only checks confirmed the corrected Motive board and Pakistan listings on Careem, KnowledgeCity, Smart Working Solutions, and Softpers. |
| UiPath Studio | The Analyzer completed with no errors. It reported an organization-level Automation Hub warning (`ST-USG-034`). Studio compiled `Crownix.JobHunterAI.CloudScheduler` 1.0.0 to a local NuGet package. |

Live acceptance still requires Crownix's Google OAuth configuration, an approved test vacancy and mailbox for email delivery, an employer-approved test requisition and key for each submission provider, and a scheduled run with the candidate's phone and computer closed. The Indeed placement and commercial web-index license are needed for live search coverage. The [release gate](RELEASE-GATE.md) lists the remaining checks.

## Homepage artwork

The built-in image generation tool produced the workspace photograph. The optimized version is bundled at `worker/career-workspace.jpg`.

Prompt

> Photorealistic editorial photograph for the right half of a premium career search platform homepage. Wide horizontal 3:2 crop. View of a quiet modern executive workspace from the side, a refined walnut desk and one leather chair in front of tall windows, soft morning light over a distant office skyline. Warm cream highlights, espresso wood, moody black ink and subtle warm brass, subdued contrast. Architectural composition with visual focus on the right, editorial photography for a luxury business magazine, believable materials and nuanced shadows. Spacious, polished and understated. No people, no text, no logos, no illustrations, no computer UI or visible labels.
