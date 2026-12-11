# Scientific Visualization: Plotting Usage, Export, and Bundled CLIs

Detailed Matplotlib/Seaborn/Plotly usage patterns, export snippets, pinned environment, and bundled CLI commands extracted from `SKILL.md`.

## Matplotlib Scoped Styles & Layout

Run shell examples from this skill directory. For custom scripts, add `scripts/` and `assets/` to `sys.path` (see `references/matplotlib_examples.md`) and create the output directory.

```python
import matplotlib as mpl
import matplotlib.pyplot as plt
from style_presets import style_context

with style_context("default", palette_name="okabe_ito_on_white"):
    fig, ax = plt.subplots(
        figsize=(89 / 25.4, 60 / 25.4),
        layout="constrained",
    )
    ax.plot(x, y, marker="o", label="Observed")
    ax.set(xlabel="Time (hours)", ylabel="Response (unit)")
    ax.legend()
```

- `layout="constrained"` supports colorbars, nested GridSpec, subfigures, and `subplot_mosaic`. Do not call `tight_layout()` afterward (it disables constrained layout).
- For exact physical dimensions, do not use `bbox_inches="tight"` unless the changed page size is intentional.

### Color Normalization

```python
norm = mpl.colors.TwoSlopeNorm(vmin=-2, vcenter=0, vmax=5)
cmap = mpl.colormaps["RdBu_r"].with_extremes(bad="#777777")
image = ax.imshow(values, norm=norm, cmap=cmap, interpolation="nearest")
fig.colorbar(image, ax=ax, label="Change (unit)")
```

Use `LogNorm`, `CenteredNorm`, `SymLogNorm`, `BoundaryNorm`, or `TwoSlopeNorm` only when its mapping matches the scientific meaning.

## Seaborn (0.13.2)

```python
sns.lineplot(
    data=frame,
    x="time",
    y="response",
    hue="treatment",
    style="treatment",
    markers=True,
    errorbar=("ci", 95),
    n_boot=5000,
    seed=20260723,
    ax=ax,
)
```

- **Repeated measurements**: Preserve subject/sample IDs. Use `units` with `estimator=None` to plot individual trajectories; for aggregate uncertainty bands, compute intervals using the independent sampling unit (e.g., subject-level bootstrap) rather than row-wise CI. See https://seaborn.pydata.org/tutorial/relational.
- **Missing rows**: Seaborn drops missing rows before drawing lines and can silently bridge gaps. Use explicit NaNs/masks with Matplotlib or draw contiguous observed segments separately.
- **API stability**: Axes-level functions fit custom Matplotlib layouts; figure-level functions create their own figures/facets. Do not customize Seaborn's internal artist lists as stable API.

## Plotly (7.1.0) & Kaleido (1.4.0)

- Use `write_html()` for interactive output and `write_image()` / `plotly.io.write_images()` for static output.
- Kaleido 1.4.0 requires Chrome/Chromium (not bundled). Plotly 7 requires MathJax 3/4, not 2.
- Current static formats: PNG, JPEG, WebP, SVG, PDF (EPS is Kaleido v0-only).
- Plotly 7 removes `engine=`, Orca, Kaleido <1, and `plotly.io.kaleido.scope`; use `plotly.io.defaults`.
- `width`, `height`, and `scale` control pixels; `scale=3` is not inherently "300 DPI".
- WebGL traces embed raster content in PDF/SVG. Plotly Express may auto-select WebGL above 1,000 rows; pass `render_mode="svg"` when vector markers are required.
- Fully offline exports require local assets for MathJax/topojson/tiles.

## Explicit Export & Provenance

```python
from figure_export import export_figure

report = export_figure(
    fig,
    "outputs/figure1",
    formats=["pdf", "png"],
    dpi=600,
    bbox_inches=None,  # preserve figure page dimensions
    provenance={
        "raw_data": "data/source.csv",
        "transformations": ["predeclared QC filter", "group mean"],
        "uncertainty": "95% bootstrap CI; seed 20260723",
        "missing_data": "retained as gaps",
    },
    write_manifest=True,
)
```

- `export_figure` refuses implicit overwrite and publishes each file atomically (multi-format batches are not a transaction). It preserves vector DPI for embedded rasters and uses TIFF LZW. Request `tiff_rgb=True` for RGB TIFF without alpha (verifies opacity first). It does not validate scientific content or publisher acceptance.
- **Editable fonts**: PDF/PS Type 42 embeds TrueType fonts; `svg.fonttype="none"` keeps text editable/searchable without embedding fonts; `svg.fonttype="path"` preserves glyphs as paths but loses editable text.
- Use an opaque explicit background unless transparency is required.

## Pinned Snapshot (Reviewed 2026-10-01)

Dated direct-dependency snapshot (create a lock in consuming projects for exact replay):

```bash
uv run --isolated --no-project --python 3.13 \
  --with "matplotlib==3.11.2" \
  --with "seaborn==0.13.2" \
  --with "plotly==7.1.0" \
  --with "kaleido==1.4.0" \
  --with "pillow==12.3.0" \
  --with "pypdf==6.19.0" \
  python your_figure.py
```

## Bundled CLIs

All bundled CLIs make no network calls, enforce input byte/pixel limits, reject final-path symlinks, and refuse overwrite without `--force`.

### Inspect Raster/Vector Metadata
Supports raster images (Pillow), SVG, PDF (pypdf), and EPS/PS; reports dimensions (UserUnit + rotation, CropBox vs MediaBox), DPI, mode, alpha, ICC, compression, and first-page PDF fonts.
```bash
uv run --isolated --no-project --python 3.13 \
  --with "pillow==12.3.0" \
  python scripts/image_metadata.py figure.tiff \
  --format tiff --mode RGB --min-dpi 300 --target-width-mm 85 \
  --alpha-policy forbid
```

### Audit Palette Contrast & Grayscale
Reports exact WCAG sRGB contrast plus pairwise CIE L* grayscale heuristic screening:
```bash
uv run --isolated --no-project --python 3.13 \
  python scripts/palette_audit.py \
  --palette okabe_ito_on_white --background FFFFFF --role graphical
```

### Plan / Screen Publisher Export
```bash
uv run --isolated --no-project --python 3.13 \
  python scripts/export_plan.py \
  --publisher nature --figure-type combination --width single --phase final
```
Add `--input figure.pdf` to screen machine-readable properties (most profiles checked 2026-10-01; Science uses 2026-07-23 snapshot; ACS is legacy guidance; zero failures != acceptance).

### Preview Styles & Smoke-Test Export
```bash
uv run --isolated --no-project --python 3.13 \
  --with "matplotlib==3.11.2" \
  python scripts/style_preview.py --output outputs/style-preview --style default --palette okabe_ito_on_white --formats png,svg

uv run --isolated --no-project --python 3.13 python scripts/style_presets.py --list
uv run --isolated --no-project --python 3.13 python scripts/style_presets.py --show nature
uv run --isolated --no-project --python 3.13 --with "matplotlib==3.11.2" python scripts/figure_export.py --demo outputs/export-smoke --manifest
```
