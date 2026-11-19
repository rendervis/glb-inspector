# Submission readiness checklist (Kiroween 2026)
Status values: **done** (verified in this folder), **not done** (an owner action or work that does not exist yet), **needs owner decision**.
Nothing here publishes, pushes or submits anything. The facts below come from the Official Rules page, https://kiroween.devpost.com/rules, as read on **19 November 2026** (page note: "Updated November 16, 2026"). Re-read it before submitting; only the owner can enter.

| Item | Status | Notes |
| --- | --- | --- |
| Submission period | info | 30 October 2026, 9:00 am PT, to **4 December 2026, 2:00 pm PT**. No extensions; late submissions are not accepted. Judging 16 Dec 2026 to 29 Jan 2027. |
| Eligibility (age of majority, teams of at most 3, country) | needs owner decision | Read section 3 of the rules for the excluded countries and the conflict-of-interest rules. |
| Built with Kiro; "insufficient use of Kiro" can disqualify | needs owner decision | `.kiro/specs/` holds the specs; `docs/KIRO_CONTRIBUTIONS.md` records what Kiro did and what was not used. Claim no more than that file. |
| New project, built during the submission period; disclose pre-existing code | needs owner decision | This folder has no git history, so the start date cannot be shown from it. Disclose any earlier code. The checkpoint folders in `GLB-Inspector-checkpoints/` are dated snapshots. |
| Category | needs owner decision | Costume Contest asks for "a haunting user interface that's polished and unforgettable" with spooky elements that "enhance your app's function". Here the theme is functional but modest: the "Rescue Lab" label, "ghost data" for unreferenced data, the header art and a scan line that follows real progress. |
| URL of a functional application | not done | Only local builds exist. Host `dist/` on a static host (owner action). If it is served under a sub-path (for example GitHub Pages), set Vite `base` and check that the samples and the workers load at the final URL. |
| Public GitHub repository with all source, assets and instructions | not done | The folder is not a git repository. Owner action: create the repository, commit and push. |
| Open-source license detectable in the repository's About section | done (file) / needs owner decision | `LICENSE` (MIT) and `package.json` `"license": "MIT"`. The holder name "GLB Inspector contributors" is a placeholder for the owner to confirm. GitHub shows it only after the push. |
| `/.kiro` at the repository root, not in `.gitignore` | done | Checked by `src/docs.test.ts`. |
| Third-party integrations authorised | done | Dependencies and their licenses are in `THIRD_PARTY_NOTICES.md` (`npm run notices`). |
| Header artwork rights | needs owner decision | Its origin and license are not recorded in this repository. Confirm before publishing. |
| Text description of features and functionality | not done | Owner writes it; the README "Reduce file size" section matches what the app does. |
| Demo video under 3 minutes, public on YouTube, on the device it was built for, no third-party trademarks or copyrighted music | not done | Owner action. A flow that is verified end to end: open the lounge chair sample, show a finding and Locate it, Create optimized copy with resizing allowed to 512 px (830.0 KiB to 445.4 KiB), show the preservation proof, Download, re-open the downloaded file. A real-model demo needs a model you may show (the CC0 SheenChair used for verification is Khronos/Wayfair; credit it). |
| Bonus categories (blog, social post starting with #KiroweenHackathon26, and others) | not done | Optional, owner action; see section 4 of the rules. |

## Verified in this folder
See "What was verified" in `README.md` (version 0.5.1, 19 November 2026) for the exact commands and counts.

## Not verified
- A real GPU, other browsers, screen readers and a full accessibility audit.
- Anything on a hosted URL (no deployment exists).