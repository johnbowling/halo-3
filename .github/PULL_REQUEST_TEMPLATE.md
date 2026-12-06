## Summary
<!-- Describe what this PR changes and why. -->

Closes #

## Faithfulness & Defaults
- [ ] Does not change retail 2007 Halo 3 default behavior (or any QoL change is an opt-in setting defaulting to original behavior).
- [ ] No copyrighted/retail files (`.iso`, `.xex`, `.map`, `.pe`, `.pack`, XDK headers, MCC assets) are included.
- [ ] Any PC-only edits in `tu/` are guarded with `#if !defined(_XBOX) || defined(__clang__)`.
- [ ] Any host C/C++ functions called from `tu/` are marked `PORT_MS_ABI`.

## Testing
<!-- Describe how you built and tested this change in-game. -->
- [ ] Built cleanly (specify Windows / Linux)
- [ ] Tested in-game (specify KBM / Controller, Single-player / Split-screen / Online)
- [ ] Ran `node server/test/smoke.js` (if touching `server/`)

## Screenshots / Clips
<!-- For UI or rendering changes, include screenshots (e.g., 1080p/4K, 21:9, HD Text on/off). -->
