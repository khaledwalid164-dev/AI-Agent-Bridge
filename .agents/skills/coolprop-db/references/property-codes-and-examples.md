# CoolProp Property Codes, Fluids, Examples, and Troubleshooting

Detailed reference extracted from `SKILL.md` for CoolProp thermophysical queries. See also `../reference.md` and `../examples.py`.

## Installation & Verification

```bash
pip install CoolProp
```

```python
import CoolProp
print(CoolProp.__version__)
print(CoolProp.get_global_param_string("version"))
```

## Property Codes (Input/Output Parameters)

### Thermodynamic Properties
| Code | Property | SI Unit | Description |
|------|----------|---------|-------------|
| `T` | Temperature | K | Absolute temperature |
| `P` | Pressure | Pa | Absolute pressure |
| `D` | Density | kg/m³ | Mass density |
| `H` | Enthalpy | J/kg | Specific enthalpy |
| `S` | Entropy | J/kg/K | Specific entropy |
| `U` | Internal Energy | J/kg | Specific internal energy |
| `Q` | Quality | - | Vapor mass fraction (0-1) |
| `Dmolar` | Molar Density | mol/m³ | Molar density |
| `Hmolar` | Molar Enthalpy | J/mol | Molar enthalpy |
| `Smolar` | Molar Entropy | J/mol/K | Molar entropy |

### Transport Properties
| Code | Property | SI Unit | Description |
|------|----------|---------|-------------|
| `V` | Viscosity | Pa·s | Dynamic viscosity |
| `L` | Thermal Conductivity | W/m/K | Thermal conductivity |
| `C` | Specific Heat (const P) | J/kg/K | Cp at constant pressure |
| `O` | Specific Heat (const V) | J/kg/K | Cv at constant volume |
| `PRANDTL` | Prandtl Number | - | Pr = μ·Cp/k |
| `I` | Surface Tension | N/m | Liquid-vapor interface |

### Phase & Critical/Triple Point Properties
| Code | Property | SI Unit | Description |
|------|----------|---------|-------------|
| `Phase` | Phase Index | - | 0=Liquid, 3=Supercritical, 5=Gas, 6=Two-phase |
| `Q` | Quality | - | 0=Saturated liquid, 1=Saturated vapor |
| `Tcrit` | Critical Temperature | K | Critical point temperature (`Props1SI`) |
| `Pcrit` | Critical Pressure | Pa | Critical point pressure (`Props1SI`) |
| `Ttriple` | Triple Point Temp | K | Triple point temperature (`Props1SI`) |
| `Ptriple` | Triple Point Press | Pa | Triple point pressure (`Props1SI`) |
| `M` | Molar Mass | kg/mol | Molecular weight (`Props1SI`) |
| `ACENTRIC` | Acentric Factor | - | Pitzer acentric factor (`Props1SI`) |

## Common Fluids

- **Water and Air**: `Water` (pure H₂O), `Air` (dry air, pseudo-pure mixture)
- **Common Refrigerants**: `R134a`, `R410A`, `R32`, `R404A`, `R407C`, `R507A`, `R22`, `R717` (NH₃), `R744` (CO₂)
- **Hydrocarbons**: `Methane`, `Ethane`, `Propane`, `n-Butane`, `IsoButane`, `n-Pentane`, `Isopentane`, `n-Hexane`, `n-Heptane`, `n-Octane`, `n-Nonane`, `n-Decane`
- **Cryogenic Gases**: `Nitrogen`, `Oxygen`, `Argon`, `Helium`, `Neon`, `Hydrogen`
- **Industrial Gases**: `CO2`, `CO`, `H2S`, `SO2`, `Ammonia`

## Query Examples

### Example 1: Water Properties at Standard Conditions
```python
from CoolProp.CoolProp import PropsSI

# Water at 25°C (298.15 K) and 1 atm (101325 Pa)
T = 298.15  # K
P = 101325  # Pa

density = PropsSI('D', 'T', T, 'P', P, 'Water')  # kg/m³
enthalpy = PropsSI('H', 'T', T, 'P', P, 'Water')  # J/kg
entropy = PropsSI('S', 'T', T, 'P', P, 'Water')  # J/kg/K
viscosity = PropsSI('V', 'T', T, 'P', P, 'Water')  # Pa·s
cp = PropsSI('C', 'T', T, 'P', P, 'Water')  # J/kg/K

print(f"Water at {T-273.15}°C and {P/1000:.1f} kPa:")
print(f"  Density: {density:.2f} kg/m³")
print(f"  Enthalpy: {enthalpy/1000:.2f} kJ/kg")
print(f"  Entropy: {entropy/1000:.4f} kJ/kg·K")
print(f"  Viscosity: {viscosity*1000:.4f} mPa·s")
print(f"  Cp: {cp/1000:.4f} kJ/kg·K")
```

### Example 2: Refrigerant Saturation Properties
```python
from CoolProp.CoolProp import PropsSI

T_sat = 298.15  # K (25°C)
fluid = 'R134a'

P_sat = PropsSI('P', 'T', T_sat, 'Q', 0, fluid)  # Pa
rho_liquid = PropsSI('D', 'T', T_sat, 'Q', 0, fluid)
h_liquid = PropsSI('H', 'T', T_sat, 'Q', 0, fluid)
s_liquid = PropsSI('S', 'T', T_sat, 'Q', 0, fluid)

rho_vapor = PropsSI('D', 'T', T_sat, 'Q', 1, fluid)
h_vapor = PropsSI('H', 'T', T_sat, 'Q', 1, fluid)
s_vapor = PropsSI('S', 'T', T_sat, 'Q', 1, fluid)
h_fg = h_vapor - h_liquid
```

### Example 3: Pressure-Enthalpy (P-H) State Point
```python
from CoolProp.CoolProp import PropsSI

P = 500000  # 5 bar = 500 kPa
h = 250000  # 250 kJ/kg

T = PropsSI('T', 'P', P, 'H', h, 'R134a')
Q = PropsSI('Q', 'P', P, 'H', h, 'R134a')
```

### Example 4: Critical and Triple Point Data
```python
from CoolProp.CoolProp import Props1SI

for fluid in ['Water', 'CO2', 'Nitrogen', 'R134a']:
    T_crit = Props1SI('Tcrit', fluid)
    P_crit = Props1SI('Pcrit', fluid)
    T_triple = Props1SI('Ttriple', fluid)
    M = Props1SI('M', fluid)
    print(f"{fluid}: Tc={T_crit-273.15:.2f}°C, Pc={P_crit/1e6:.2f} MPa, Tt={T_triple-273.15:.2f}°C, M={M*1000:.2f} g/mol")
```

### Example 5: Viscosity Temperature Dependence
```python
from CoolProp.CoolProp import PropsSI
import numpy as np

P = 101325  # Pa
for T in np.linspace(273.15, 373.15, 11):
    mu = PropsSI('V', 'T', T, 'P', P, 'Water') * 1000  # mPa·s
    print(f"{T-273.15:5.0f} °C -> {mu:.4f} mPa·s")
```

### Example 6: Two-Phase Properties
```python
from CoolProp.CoolProp import PropsSI

P = 1000000  # 1 MPa
Q = 0.5      # 50% vapor
T = PropsSI('T', 'P', P, 'Q', Q, 'R134a')
h = PropsSI('H', 'P', P, 'Q', Q, 'R134a')
s = PropsSI('S', 'P', P, 'Q', Q, 'R134a')
rho = PropsSI('D', 'P', P, 'Q', Q, 'R134a')
```

## Temperature, Pressure, and Phase Regions

- **Temperature Ranges**: Triple point `< T < Tmax` (typically up to ~2000 K). Check with `Props1SI('Tmin', fluid)` and `Props1SI('Tmax', fluid)`.
- **Pressure Ranges**: Triple point pressure `< P < pmax` (up to ~1000 MPa). Check with `Props1SI('pmin', fluid)` and `Props1SI('pmax', fluid)`.
- **Phase Regions**:
  1. Subcooled Liquid: `T < T_sat(P)` or `P > P_sat(T)`
  2. Two-Phase: `T = T_sat` and `0 < Q < 1`
  3. Superheated Vapor: `T > T_sat(P)` or `P < P_sat(T)`
  4. Supercritical: `T > T_crit` and `P > P_crit`

## Error Handling & Safe Query Pattern

- **"Two saturation inputs are not valid"**: `(T, P)` used in two-phase region -> use `(T, Q)` or `(P, Q)`.
- **"Value is outside range"**: Check `Tmin`, `Tmax`, `pmin`, `pmax` via `Props1SI`.
- **"Fluid not found"**: Fluid names are case-sensitive; check `CoolProp.__fluids__`.
- **"Unable to match the inputs"**: Verify inputs are physically reasonable.

```python
from CoolProp.CoolProp import PropsSI

def safe_props(output, input1, value1, input2, value2, fluid):
    """Query CoolProp with error handling."""
    try:
        return PropsSI(output, input1, value1, input2, value2, fluid)
    except Exception as e:
        print(f"Error querying {fluid}: {e}")
        return None
```

## Engineering Applications

- **HVAC System Design**: Refrigerant cycle analysis, heat exchangers, COP calculations.
- **Power Cycles**: Rankine, Brayton, and Organic Rankine Cycles (ORC).
- **Process Engineering**: Heat transfer, pipe flow/pressure drop, phase equilibrium, storage tank design.
- **Cryogenic Systems**: Liquefaction, storage/handling, heat leak calculations.

## External Resources

- CoolProp Website: http://www.coolprop.org/
- Python High-Level API: http://www.coolprop.org/coolprop/HighLevelAPI.html
- Pure & Pseudo-Pure Fluids: http://www.coolprop.org/fluid_properties/PurePseudoPure.html
- Validation Data: http://www.coolprop.org/validation/index.html
- GitHub: https://github.com/CoolProp/CoolProp
- Bell, I. H., Wronski, J., Quoilin, S., & Lemort, V. (2014). *Ind. Eng. Chem. Res.*, 53(6), 2498-2508.
- Lemmon, E. W., Huber, M. L., & McLinden, M. O. (2013). NIST REFPROP v9.1.
