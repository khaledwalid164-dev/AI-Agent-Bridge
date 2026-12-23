---
name: chemeng-physics-verifier
version: "1.0.0"
license: MIT
description: "Applies deterministic mass, energy, stoichiometry, dimensional, and second-law thermodynamic checks before accepting LLM chemical or physics engineering answers. Use when reviewing reactor, heat exchanger, distillation, or thermo calculations."
requires:
  bins: []
  env: []
---

# Chemical Engineering & Physics Verifier

Deterministic sanity-check gate preventing plausible-sounding but physically impossible LLM engineering outputs.

## When to Use
- When an LLM answers chemical engineering, thermodynamics, transport, reaction kinetics, or physics design questions (heat exchangers, CSTR/PFR reactors, distillation, pumps, compressors).
- When `coolprop`/`cantera`/`aspen` are unavailable offline and a cloud model performs symbolic or numeric estimation.

## Do NOT
- Do NOT accept an LLM numerical answer solely because its prose reads fluently or ends with `"verified"`.
- Do NOT mix gauge and absolute pressure (`barg` vs `bara`), or `°C` and `K` inside ideal-gas, Arrhenius, Carnot, or radiation formulas.
- Do NOT accept perpetual-motion outputs: negative entropy generation (`ΔS_gen < 0`), COP/efficiency above the Carnot bound, or conversion outside `[0, 1]`.
- Do NOT fabricate fluid property values when reference tables (CoolProp/NIST/Cantera) were not queried; mark estimates explicitly as `unverified_estimate`.

## Mandatory Check Sequence
1. **Dimensional & Unit Audit:** Convert every input to SI (`K`, `Pa`, `kg`, `mol`, `J`, `s`, `m`) before arithmetic. Verify left- and right-hand side dimensions match.
2. **Mass & Atom Balance:** Confirm $\sum \dot{m}_{\text{in}} - \sum \dot{m}_{\text{out}} + \dot{m}_{\text{acc}} = 0$ (and element counts match across reaction stoichiometry). Reject relative residuals `> 1%` unless flagged as approximate.
3. **First-Law Energy Balance:** Verify $\dot{Q} - \dot{W}_s = \Delta \dot{H} + \Delta \dot{E}_k + \Delta \dot{E}_p$ with consistent enthalpy reference state and reaction heat sign convention (exothermic `ΔH_rxn < 0`).
4. **Second-Law & Bounds Check:** Check:
   - $\dot{S}_{\text{gen}} \ge 0$ (adiabatic turbine/compressor efficiency `0 < η_is <= 1`).
   - Heat exchanger approach temperatures satisfy `ΔT_min > 0` (no temperature cross in counter-current exchanger).
   - Mole/mass fractions sum to `1.0 ± 1e-3`, each in `[0, 1]`.
   - Phase equilibrium / fugacity / compressibility remain physically valid for the state.
5. **Cloud vs Local Tool Honesty:** When local CoolProp/Cantera binaries are offline, emit an explicit fallback notice and route deterministic verification to `chemeng-cloud` (GitHub Actions runner) when available.

## Explore -> Act -> Verify
1. **Explore:** Extract equations, state points, units, and assumptions from the candidate answer into structured JSON.
2. **Act:** Run each conservation, dimensional, and second-law bound check deterministically (Python/SymPy/JS).
3. **Verify:** Reject or escalate (`needs_human`) any calculation failing a physical bound; require explicit source/tool provenance for property data.

## Reference Anchors
- `src/smart-task-router.mjs` — `chemeng` domain routing (`chemeng-cloud` fallback + offline `local-coolprop-cantera` honesty notice).
- `src/verdict.mjs` — `bridge.review.v1` schema (`reject` / `needs_human` with concrete findings).

## Thinking / Cache
- Keep the SI conversion table and conservation laws in the static system prefix so repeated verification calls hit prompt cache.
