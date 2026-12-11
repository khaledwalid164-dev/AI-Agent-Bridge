---
name: scientific-visualization
description: Creates and audits truthful, accessible, publication-ready scientific figures with Matplotlib, Seaborn, or Plotly. Use it for figure design, multi-panel layouts, uncertainty and missing-data displays, color/contrast review, image metadata validation, and journal export planning.
license: MIT
compatibility: Requires Python 3.11+ and uv for pinned examples. Bundled CLIs are network-free and load Matplotlib, Pillow, or pypdf only when needed. Plotly static export with Kaleido v1 requires a compatible Chrome/Chromium installation.
allowed-tools: Read Write Edit Bash Glob Grep
metadata:
  version: "1.4"
  last-reviewed: "2026-10-01"
  skill-author: K-Dense Inc.
---

# Scientific Visualization

Build figures that preserve scientific meaning before optimizing appearance. Separate universal principles from dated publisher rules, preserve raw data and transformations, use color redundantly, and inspect delivered files rather than trusting plotting defaults.

## Non-negotiable Guardrails

- Never alter, hide, invent, or selectively enhance data to improve a figure.
- Preserve raw tables/images, exclusions, missing-value codes, analysis code, normalization, binning, image adjustments, and random seeds.
- Do not infer journal requirements. Identify the exact journal, article type, figure type, and submission phase; verify live official guidance.
- Do not claim that a palette, DPI value, format, or automated report makes a figure accessible or journal-compliant.
- Do not silently connect missing observations, suppress inconvenient points, upsample images as if detail increased, or tune axes/dual axes to exaggerate a conclusion.
- Keep interactive and static outputs distinct. Interactive hover never substitutes for labels, alt text, keyboard access, a data table, or a static fallback.

Read [references/publication_guidelines.md](references/publication_guidelines.md) for integrity checks; read [references/journal_requirements.md](references/journal_requirements.md) only after target journal and phase are known.

## 6-Step Workflow

1. **Define evidence and destination**: Record audience/medium, exact publisher/journal, article/figure type, submission phase, target width, variable semantics/units, replicate structure, missing/censored values, uncertainty estimator, transformations, and provenance. If unknown, label publisher choices as provisional.
2. **Choose an honest encoding**: Prefer position on a common scale. Include zero for bars/areas; disclose nonzero limits/breaks on points/lines; name uncertainty (`SD`, `SE`, `CI`, `n`, replication unit); show raw observations when feasible; distinguish missing/zero/censored/excluded; scale area/volume (not radius) and avoid decorative 3D; declare log bases and zero handling; record bins/smoothing/normalization; prefer aligned panels over dual axes; preserve original images and show scale bars.
3. **Design accessibility in**: Pair color with markers, line styles, hatching, direct labels, or facets; match palette semantics (qualitative/sequential/diverging/cyclic); audit contrast at rendered size (WCAG 2.2: 4.5:1 normal text, 3:1 large text and graphical objects); provide alt text/descriptions/data tables. See [references/color_palettes.md](references/color_palettes.md).
4. **Implement with scoped styles**: Use Matplotlib's OO API with `style_context()` and `layout="constrained"` (never follow with `tight_layout()`, and avoid `bbox_inches="tight"` when exact page dimensions matter). Account for within-subject dependence and explicit NaNs in Seaborn (0.13.2), and `render_mode="svg"` / Kaleido 1.4.0 Chrome requirements in Plotly (7.1.0). See [references/cli-and-plotting-usage.md](references/cli-and-plotting-usage.md).
5. **Export explicitly & record provenance**: Use `figure_export.py` (`export_figure`) with explicit `dpi`, `bbox_inches=None`, `tiff_rgb=True` when RGB TIFF is needed, opaque background, and embedded/Type 42 fonts.
6. **Inspect, compare, and review**: Run `scripts/image_metadata.py`, `scripts/palette_audit.py`, and `scripts/export_plan.py`, inspect at final size, and re-check live journal rules before upload.

## Bundled Assets, CLIs, and References

- **References**:
  - [references/cli-and-plotting-usage.md](references/cli-and-plotting-usage.md) — Matplotlib/Seaborn/Plotly code patterns, export snippets, pinned `uv` environment, and bundled CLI commands (`image_metadata.py`, `palette_audit.py`, `export_plan.py`, `style_preview.py`, `style_presets.py`, `figure_export.py`)
  - [references/publication_guidelines.md](references/publication_guidelines.md) — integrity, deceptive encodings, accessibility, static/interactive output
  - [references/color_palettes.md](references/color_palettes.md) — palette semantics, exact hex values, WCAG contrast, grayscale caveats
  - [references/journal_requirements.md](references/journal_requirements.md) — phase-specific official publisher snapshots
  - [references/matplotlib_examples.md](references/matplotlib_examples.md) — runnable Matplotlib/Seaborn/Plotly patterns
  - [references/sources.md](references/sources.md) — official URLs, dates, versions, and research basis
- **Assets**: `assets/publication.mplstyle`, `assets/nature.mplstyle`, `assets/presentation.mplstyle`, `assets/color_palettes.py`, `assets/publisher_profiles.json` (use double-quoted hex strings in `.mplstyle` files).

## Final Review Checklist

- [ ] Raw data/images, transformation code, missing values, exclusions, bins, normalization, and uncertainty are preserved and explicit.
- [ ] Baselines, scales, limits, area/volume encodings, redundant cues, and rendered contrast are honest and accessible.
- [ ] Physical dimensions, DPI, format, fonts, transparency, and file size inspected; live publisher rules verified; no automated report claimed as compliance certification.

## Citing Scientific Agent Skills

If this skill materially contributed to a manuscript, report, presentation, or code release, cite the current version of:

> Kassis, T., Agarwal, V., He, Y., Patel, D., & Brueckner, A. M. (2026). Scientific Agent
> Skills: A Library of Procedural Knowledge for Research Agents. arXiv:2609.00065.
> https://doi.org/10.48550/arXiv.2609.00065
