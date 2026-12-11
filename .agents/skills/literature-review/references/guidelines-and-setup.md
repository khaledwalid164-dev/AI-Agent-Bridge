# Literature Review Guidelines, Schematics, and Setup

Supporting setup, schematic generation, and external reference details extracted from `SKILL.md`.

## Conceptual Schematics (Optional)

Conceptual schematics are optional. The bundled generator needs `OPENROUTER_API_KEY` and creates a PNG draft with up to two generation/review iterations:

```bash
python scripts/generate_schematic.py "Conceptual evidence map; labels from the reviewed extraction table" \
  -o figures/evidence_map.png --doc-type journal --iterations 2
```

Generation uses OpenRouter's `POST /api/v1/images` with `google/gemini-3.1-flash-image`; review uses `POST /api/v1/chat/completions` with `google/gemini-3.7-flash`. The output path must end in `.png`. Inspect labels, counts, arrows, and accessibility yourself: `success` means an image was saved, whereas `quality_met`, `final_reviewed`, and `termination_reason` in the review log describe the automated review. Neither proves scientific accuracy. A failed refinement preserves the previous draft. Check current model availability before running paid generation; do not fabricate study counts in an image prompt.

## Best Practices Details

### Search Strategy
1. **Pilot the question**: Optionally use `parallel-cli search` for scoping, then test database queries against known eligible reports.
2. **Choose complementary sources**: Justify database and registry coverage for the question; no fixed number of databases guarantees completeness.
3. **Include preprint servers**: Captures latest unpublished findings (bioRxiv, medRxiv, arXiv).
4. **Document everything**: Search strings, dates, result counts for reproducibility — save all `parallel-cli` output to `sources/`.
5. **Test and refine**: Run pilot searches, review results, adjust search terms.
6. **Preserve all eligible records**: Citation counts can order exploratory reading but must not determine eligibility or replace risk-of-bias assessment.
7. **Verify retrieved content**: Extraction can be incomplete; obtain the actual full report, or record it as not retrieved.

### Screening, Synthesis, and Writing
- **Clear criteria & systematic screening**: Document inclusion/exclusion criteria before screening Title -> Abstract -> Full text; record exclusion reasons.
- **Two reviewers**: Use two independent reviewers for final full-text eligibility and document disagreement resolution; disclose any single-reviewer limitation.
- **Thematic synthesis**: Group by themes (not study-by-study), compare/contrast evidence quality, and note gaps and publication bias.
- **Objective, specific writing**: Follow structured template (`assets/review_template.md`), include numbers/statistics/effect sizes, and state search dates clearly.

## Dependencies & System Tools

### Optional search CLI
```bash
# CLI syntax checked with parallel-cli 0.9.3
uv tool install "parallel-web-tools[cli]==0.9.3"
# Authenticate: parallel-cli auth (or set PARALLEL_API_KEY)
```

### Python tooling
```bash
uv run --isolated --with requests==2.34.2 python scripts/verify_citations.py review.md
```

### Required System Tools (PDF Export)
```bash
# Pandoc
brew install pandoc        # macOS
apt-get install pandoc     # Linux

# XeLaTeX
brew install --cask mactex       # macOS
apt-get install texlive-xetex    # Linux

# Check dependencies
python scripts/generate_pdf.py --check-deps
```

## External Resources

- **PRISMA (Systematic Reviews)**: https://www.prisma-statement.org/
- **PRISMA 2020 Flow Diagram**: https://www.prisma-statement.org/prisma-2020-flow-diagram
- **Cochrane Handbook**: https://training.cochrane.org/handbook
- **Cochrane Selection Guidance**: https://www.cochrane.org/authors/handbooks-and-manuals/handbook/current/chapter-04
- **AMSTAR 2 (Review Quality)**: https://amstar.ca/
- **MeSH Browser**: https://meshb.nlm.nih.gov/search
- **PubMed Advanced Search**: https://pubmed.ncbi.nlm.nih.gov/advanced/
- **Boolean Search Guide**: https://www.ncbi.nlm.nih.gov/books/NBK3827/
- **APA Style**: https://apastyle.apa.org/
- **Nature Portfolio Standards**: https://www.nature.com/nature-portfolio/editorial-policies/reporting-standards
- **NLM/Vancouver**: https://www.nlm.nih.gov/bsd/uniform_requirements.html
