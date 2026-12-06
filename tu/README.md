# tu/: decompiled Halo 3 translation units

Each file under `tu/<library>/<object>.cpp` corresponds to a retail Halo 3 (`default.xex`, Title ID `4D5307E6`) translation unit with its functions in retail order and original `// @flags` line.

When making PC-port edits here:
* Keep changes minimal and prefer putting host/port logic under `port/` with a thin wrapper header in `include/`.
* Wrap PC-only code in `#if !defined(_XBOX) || defined(__clang__)` so the retail Xbox 360 PPC build remains byte-matching.
* Mark any host function called from `tu/` with `PORT_MS_ABI`.

See [`CONTRIBUTING.md`](../CONTRIBUTING.md) and [`AGENTS.md`](../AGENTS.md) for the full guidelines.
