---
name: coolprop-db
description: "Query thermodynamic properties for 100+ fluids from CoolProp database"
category: databases
domain: fluids
complexity: basic
dependencies:
  - CoolProp
---

# CoolProp Database Skill

Query thermodynamic and transport properties for 100+ pure and pseudo-pure fluids (water, air, refrigerants, hydrocarbons, cryogens, industrial gases) using CoolProp Helmholtz equations of state validated against NIST REFPROP.

## Core API Functions

```python
from CoolProp.CoolProp import PropsSI, Props1SI

# Two-input state query: PropsSI(output, in1_name, in1_val, in2_name, in2_val, fluid)
rho = PropsSI('D', 'T', 298.15, 'P', 101325, 'Water')  # kg/m³

# Single-input fluid constant: Props1SI(param, fluid)
T_crit = Props1SI('Tcrit', 'Water')  # K
```

## Quick Reference Table

| Task | Function | Example |
|------|----------|---------|
| Two-input property | `PropsSI(out, in1, v1, in2, v2, fluid)` | `PropsSI('D', 'T', 300, 'P', 101325, 'Water')` |
| Single-input property | `Props1SI(param, fluid)` | `Props1SI('Tcrit', 'Water')` |
| Saturated liquid | Use `Q=0` | `PropsSI('H', 'T', 300, 'Q', 0, 'R134a')` |
| Saturated vapor | Use `Q=1` | `PropsSI('H', 'T', 300, 'Q', 1, 'R134a')` |
| Two-phase state | Use `0 < Q < 1` | `PropsSI('D', 'P', 500000, 'Q', 0.5, 'R134a')` |
| List all fluids | `CoolProp.__fluids__` | `import CoolProp; print(CoolProp.__fluids__)` |

## Key Property & Fluid Categories

- **Thermodynamic (`PropsSI`)**: `T` (K), `P` (Pa), `D` (kg/m³), `H` (J/kg), `S` (J/kg/K), `U` (J/kg), `Q` (0-1), `Dmolar`, `Hmolar`, `Smolar`
- **Transport (`PropsSI`)**: `V` (Pa·s), `L` (W/m/K), `C` (Cp, J/kg/K), `O` (Cv, J/kg/K), `PRANDTL`, `I` (N/m)
- **Phase / Fluid Constants**: `Phase`, `Tcrit`, `Pcrit`, `Ttriple`, `Ptriple`, `M`, `ACENTRIC`, `Tmin`, `Tmax`, `pmin`, `pmax`
- **Common Fluids**: `Water`, `Air`, `R134a`, `R410A`, `R32`, `R717`, `R744` / `CO2`, `Methane`, `Ethane`, `Propane`, `Nitrogen`, `Oxygen`, `Argon`, `Helium`, `Hydrogen`, `Ammonia`

## Input Pair Rules & Best Practices

1. **Always use SI units** for inputs and outputs (`K`, `Pa`, `kg/m³`, `J/kg`, `J/kg/K`, `Pa·s`).
2. **Respect input pair restrictions**:
   - `(T, P)`: Single-phase only (fails in two-phase region).
   - `(P, Q)` / `(T, Q)`: Two-phase and saturation (`0 <= Q <= 1`).
   - `(P, H)`, `(P, S)`, `(H, S)`: Valid across all phase regions.
3. **Validate fluid names & ranges**: Fluid names are case-sensitive; check `Tmin`/`Tmax`/`pmin`/`pmax` via `Props1SI`.
4. **Wrap queries in `try/except`** and cache repeated fluid constants (`Props1SI`).

## References

- [references/property-codes-and-examples.md](references/property-codes-and-examples.md): Full property code tables, fluid list, 6 worked Python examples, error handling patterns, and external docs.
- [reference.md](reference.md): Comprehensive supported fluids, EOS details, unit conversions, and full API reference.
- [examples.py](examples.py): Runnable Python example script.
