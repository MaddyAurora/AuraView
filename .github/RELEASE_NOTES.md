## AuraView v0.4.2

- Add a document-start YouTube ad-schedule filter synced with the ad blocker so direct YouTube links, reloads, and new tabs strip embedded player ad schedules before playback starts.
- Prevent in-page redirects and URL changes from canceling explicit address-bar or initial tab navigations.
- Add lock-tracked temporary download directories with automatic startup cleanup so abandoned folders and session cookies left behind by crashes or forced closes are removed safely.
- Update bundled `yt-dlp` to `2026.12.12`, pin FFmpeg to a stable month-end build (`N-129398-gbfce5ca571`), and refresh frontend and Rust dependencies.

### Windows installers
Choose the **EXE setup** or **MSI installer** below for Windows x64. Both bundle the configured video download tools and ad-blocking resources.

> The installers are not code-signed, so Windows SmartScreen may show a warning.
