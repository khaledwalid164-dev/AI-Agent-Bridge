---
name: literature-review
description: Conducts systematic, scoping, and narrative literature reviews using PubMed, arXiv, bioRxiv, Semantic Scholar, and other appropriate sources. Use for research synthesis, reproducible literature searches, screening, citation checking, or preparing Markdown and PDF reviews. Tracks search coverage, records versus studies, and evidence limitations; supports meta-analysis planning but does not supply a meta-analysis engine.
allowed-tools: Read Write Edit Bash
license: MIT license
compatibility: Python 3.10+ with requests; network for DOI checks and searches. Optional parallel-cli requires Parallel authentication. PDF export needs Pandoc and XeLaTeX; AI schematics need OPENROUTER_API_KEY.
metadata:
  version: "1.11"
  last-reviewed: "2026-09-30"
  skill-author: K-Dense Inc.
  openclaw:
    primaryEnv: OPENROUTER_API_KEY
    envVars:
    - name: OPENROUTER_API_KEY
      required: false
      description: OpenRouter API key for the skill's LLM-powered steps.
---

# Literature Review

Conduct systematic, scoping, and narrative literature reviews across bibliographic databases, synthesize findings thematically, verify all citations against actual sources, and generate Markdown/PDF deliverables.

Use discipline-appropriate bibliographic databases for reproducible searches, with **parallel-web** (`parallel-cli search`) for scoping and supplementary discovery only. Ranked web results and excerpts do not establish exhaustive coverage or substitute for full-text assessment. Bundled scripts process normalized records, check DOI registration, and render documents; they do not run a complete review automatically.

## When to Use This Skill

- Systematic, scoping, or meta-analysis-planning literature reviews for research or publication
- Synthesizing state-of-the-art knowledge, identifying research gaps, or drafting thesis/paper review sections
- Reproducible multi-database search, screening, citation verification, and formatted PDF/Markdown export

## Core Workflow

Run reviews in seven phases (commands and templates in [references/core_workflow.md](references/core_workflow.md)):

1. **Planning and scoping** — research question, inclusion/exclusion criteria, and scope.
2. **Systematic literature search** — multi-database queries with recorded search strings, dates, and counts.
3. **Screening and selection** — title/abstract then full-text screening with PRISMA counts and exclusion reasons.
4. **Data extraction and quality assessment** — structured extraction and risk-of-bias/quality appraisal.
5. **Synthesis and analysis** — thematic synthesis across studies (never study-by-study summaries).
6. **Citation verification** — run `scripts/verify_citations.py` and verify every reference and claim against the source.
7. **Document generation** — assemble review with complete bibliography (`assets/review_template.md`, `scripts/generate_pdf.py`).

## Guardrails & PRISMA Invariants

- **Records vs. Reports vs. Studies**: Deduplicate records by DOI/title, then link multiple reports from the same study (preprints, protocols, follow-ups) via trial IDs, cohorts, sites, and dates. Reconcile PRISMA counts separately (`records screened`, `reports sought/not retrieved/assessed`, `reports excluded with reasons`, `included studies`) and avoid double-counting participants.
- **DOI != Claim Support**: A registered DOI can still identify the wrong work; verify identity, claim support, corrections, and retractions against the actual source.
- **No Shortcuts**: Search multiple databases + preprints, document every query/date, assess study quality, and never use citation counts as eligibility criteria.
- **PRISMA & Schematics**: Use deterministic tables/plots for exact numbers and PRISMA 2020 flow counts. Optional AI schematics (`scripts/generate_schematic.py`, requires `OPENROUTER_API_KEY`) require manual verification of labels, counts, and arrows (see [references/guidelines-and-setup.md](references/guidelines-and-setup.md)).
- **`$0` Budget Hard-Stop**: Paid OpenRouter schematic generation is blocked by default; pass `--allow-paid` explicitly only when the owner approves paid spend. Never scan ancestor directories for `.env` files — pass `OPENROUTER_API_KEY` via `os.environ` or an explicit `--env-file`. Default to free deterministic charts, Markdown tables, and PRISMA counts.
- **`gget search` boundary**: `gget search` queries Ensembl identifiers, not PubMed/bioRxiv; biological entity databases do not replace bibliographic search.

## Integration with Other Skills

- `parallel-web` (supplementary discovery/URL extraction), `citation-management` (BibTeX/CSL), `pubmed-database` / `paper-lookup` (domain retrieval), `matplotlib` / `seaborn` (evidence plots), `venue-templates` (journal formatting).

## Bundled Resources & References

- **References**:
  - [references/core_workflow.md](references/core_workflow.md) — full 7-phase procedure, commands, and templates
  - [references/database_strategies.md](references/database_strategies.md) — database search strategies and API request/response limits
  - [references/search_and_citation.md](references/search_and_citation.md) — per-database search guidance and citation styles
  - [references/citation_styles.md](references/citation_styles.md) — APA, Nature, Vancouver, Chicago, IEEE formatting
  - [references/example_workflow.md](references/example_workflow.md) — illustrative end-to-end worked recipe
  - [references/guidelines-and-setup.md](references/guidelines-and-setup.md) — AI schematics, detailed best practices, Pandoc/XeLaTeX/uv dependencies, and external URLs
- **Scripts & Assets**: `scripts/search_databases.py`, `scripts/verify_citations.py`, `scripts/generate_pdf.py`, `scripts/generate_schematic.py`, `assets/review_template.md`.

## Verification Scope & Citation

The 2026-09-30 refresh verifies documented service contracts, offline tests, and small public read-only probes; example queries with placeholder topics/files are illustrative, not proof of search completeness.

If this skill materially contributed to a manuscript, report, presentation, or code release, cite the current version of:

> Kassis, T., Agarwal, V., He, Y., Patel, D., & Brueckner, A. M. (2026). Scientific Agent
> Skills: A Library of Procedural Knowledge for Research Agents. arXiv:2609.00065.
> https://doi.org/10.48550/arXiv.2609.00065
