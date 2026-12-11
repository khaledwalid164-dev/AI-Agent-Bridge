# Common Identifier Formats, Resolution, and POST Requests

Reference tables and resolution workflows extracted from `SKILL.md`.

## Common Identifier Formats

| Identifier | Format | Example | Used by |
|---|---|---|---|
| UniProt accession | 6 or 10 alphanumeric characters | `P04637` (TP53), `A0A024RBG1` | UniProt, STRING, AlphaFold, Reactome mapping |
| Ensembl gene ID | `ENSG###########` | `ENSG00000141510` | Ensembl, Open Targets, GTEx |
| NCBI Gene ID | Integer | `7157` (TP53) | NCBI Gene, GEO, DisGeNET, HPO |
| HGNC ID | `HGNC:#####` | `HGNC:11998` | Monarch |
| PubChem CID | Integer | `2244` (aspirin) | PubChem |
| ZINC ID | `ZINC` + 12 digits (ZINC15-style) | `ZINC000000000053` (aspirin) | ZINC |
| ENA Project | `PRJEB` + digits | `PRJEB40665` | ENA |
| ENA Run | `ERR` + digits | `ERR1234567` | ENA |
| ENA Experiment | `ERX` + digits | `ERX1234567` | ENA |
| ENA Sample | `ERS` + digits | `ERS1234567` | ENA |
| ChEMBL ID | `CHEMBL####` | `CHEMBL25` (aspirin) | ChEMBL |
| Reactome stable ID | `R-HSA-######` | `R-HSA-109581` | Reactome |
| HP term | `HP:#######` | `HP:0001250` (seizure) | HPO (URL-encode colon as `%3A`) |
| MONDO disease | `MONDO:#######` | `MONDO:0007947` | Monarch |
| GO term | `GO:#######` | `GO:0008150` | QuickGO, Gene Ontology |
| dbSNP rsID | `rs########` | `rs334` | dbSNP, GWAS Catalog, gnomAD |
| GENCODE ID | `ENSG###.##` (versioned) | `ENSG00000139618.14` | GTEx (requires version suffix) |

## Identifier Resolution Workflows

- **Genes**: Symbol (e.g. `"TP53"`) -> **NCBI Gene** (`esearch` by symbol) -> NCBI Gene ID -> convert to Ensembl ID via **Ensembl** `/xrefs/symbol/homo_sapiens/{symbol}`, or to UniProt accession via **UniProt** search (`gene_exact:{symbol} AND organism_id:9606`).
- **Compounds**: Name -> **PubChem** `/compound/name/{name}/cids/JSON` -> CID -> convert to ChEMBL ID via **UniChem** or **ChEMBL** molecule search. If name lookup fails, try SMILES, InChIKey, or CAS number.
- **Variants**: Resolve rsIDs through **dbSNP**, **ClinVar**, or **GWAS Catalog**. An rsID can name multiple alleles; select exact build/ref/alt before a **gnomAD** query. Use **Ensembl** VEP for consequence annotations and **RegulomeDB** for regulatory evidence. Compare score model/release/build across sources such as MyVariant; an API response alone does not establish that one score is newer or clinically definitive.
- **Diseases**: Name -> **Open Targets** or **Monarch** search -> EFO or MONDO ID -> use in downstream queries.

## POST and Custom-Header Requests

| Database | Request requirement |
|---|---|
| Open Targets | POST GraphQL JSON to `https://api.platform.opentargets.org/api/v4/graphql` |
| gnomAD | POST GraphQL JSON to `https://gnomad.broadinstitute.org/api` |
| RummaGEO | POST GraphQL JSON to `https://rummageo.com/graphql`; enrichment also requires a background UUID |
| GDC/TCGA | GET or POST; POST JSON is convenient for complex filters |
| SEC EDGAR | GET to documented data endpoints with an identifying `User-Agent` header |
