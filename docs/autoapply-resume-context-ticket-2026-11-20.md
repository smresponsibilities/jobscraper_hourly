# AP-6: Reuse the application context for setup resume rendering

The drain forks an application context before building a tailored resume, but
`buildTailoredResumePair` launches another full browser for PDF rendering. The
runner may then render again using the live job description. Live-description
tailoring remains necessary when the posting differs from preflight input.

Reuse the existing application context for the setup render. The builder owns
only its temporary page; it must never close the supplied context or browser.
Standalone callers retain the existing owned-browser path. Bound cleanup waits,
preserve cancellation checks and publish artifacts only after successful PDF
generation. Existing per-job content, filenames and artifact behavior remain.

Acceptance: setup rendering does not launch another browser; the parent context
remains usable after success and cancellation; cancellation preserves prior PDF
and DOCX artifacts; standalone cancellation still closes its owned browser.

Implemented with an optional supplied `BrowserContext`; the drain passes the
already-forked application context. Temporary-page and owned-browser cleanup
waits are bounded to 3.5 seconds. Live-description rerendering remains unchanged.

Verification: the real-browser context fixture passes, including successful PDF
and DOCX rendering, zero extra launch calls, parent usability and preservation of
previous artifacts on abort. Both existing standalone cancellation checks pass.
Production typecheck passes. Logs: `out/resume-context-tests.log`,
`out/resume-context-cancellation.log`, `out/resume-context-typecheck.log`.
