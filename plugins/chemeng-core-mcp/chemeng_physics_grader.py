"""Clean-room thermodynamic & Second-Law physics grader for chemeng-core-mcp.

Zero external dependencies (Python stdlib only). Enforces strict SI inputs,
rejects booleans/non-finite numbers, checks First-Law energy balance,
terminal temperature approaches (no temperature cross), LMTD validity,
pressure-drop sign, and Second-Law entropy generation (S_gen >= 0).

Entropy model assumption:
- When explicit ``entropy_j_kg_k`` values are supplied on both inlet and outlet
  streams, exact ``m * (s_out - s_in)`` is used.
- Otherwise, when ``cp_j_kg_k`` is supplied without ``r_specific_j_kg_k`` and
  inlet/outlet pressures, the grader defaults to the **incompressible / isobaric**
  approximation ``m * cp * ln(T_out / T_in)`` (pressure work/entropy term omitted).
- When ``r_specific_j_kg_k`` and both inlet and outlet pressures (``pressure_pa``
  or ``pressure_in_pa``/``pressure_out_pa``) are supplied, the optional
  compressible ideal-gas pressure-change entropy term
  ``-m * R_s * ln(P_out / P_in)`` is added.
"""

from __future__ import annotations

import math
from typing import Any

DEFAULT_TOLERANCE = 1e-6


def _finite_number(value: Any, name: str) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValueError(f"{name} must be a finite number")
    parsed = float(value)
    if not math.isfinite(parsed):
        raise ValueError(f"{name} must be a finite number")
    return parsed


def _optional_finite(value: Any, name: str) -> float | None:
    if value is None:
        return None
    return _finite_number(value, name)


def _parse_hx_stream(stream: Any, label: str) -> dict[str, float | None]:
    if not isinstance(stream, dict):
        raise ValueError(f"{label} must be a mapping")
    m = _finite_number(stream.get("mass_flow_kg_s"), f"{label}.mass_flow_kg_s")
    t = _finite_number(stream.get("temp_k"), f"{label}.temp_k")
    if m < 0.0:
        raise ValueError(f"{label}.mass_flow_kg_s must be non-negative")
    if t <= 0.0:
        raise ValueError(f"{label}.temp_k must be strictly positive (K)")
    h = _optional_finite(stream.get("enthalpy_j_kg"), f"{label}.enthalpy_j_kg")
    s = _optional_finite(stream.get("entropy_j_kg_k"), f"{label}.entropy_j_kg_k")
    cp = _optional_finite(stream.get("cp_j_kg_k"), f"{label}.cp_j_kg_k")
    if cp is not None and cp <= 0.0:
        raise ValueError(f"{label}.cp_j_kg_k must be strictly positive")
    p = _optional_finite(stream.get("pressure_pa"), f"{label}.pressure_pa")
    if p is not None and p <= 0.0:
        raise ValueError(f"{label}.pressure_pa must be strictly positive (Pa)")
    p_in = _optional_finite(stream.get("pressure_in_pa"), f"{label}.pressure_in_pa")
    if p_in is not None and p_in <= 0.0:
        raise ValueError(f"{label}.pressure_in_pa must be strictly positive (Pa)")
    p_out = _optional_finite(stream.get("pressure_out_pa"), f"{label}.pressure_out_pa")
    if p_out is not None and p_out <= 0.0:
        raise ValueError(f"{label}.pressure_out_pa must be strictly positive (Pa)")
    r_s = _optional_finite(stream.get("r_specific_j_kg_k"), f"{label}.r_specific_j_kg_k")
    if r_s is not None and r_s <= 0.0:
        raise ValueError(f"{label}.r_specific_j_kg_k must be strictly positive (J/(kg*K))")
    return {
        "m": m,
        "t": t,
        "h": h,
        "s": s,
        "cp": cp,
        "p": p,
        "p_in": p_in,
        "p_out": p_out,
        "r_s": r_s,
    }


def _side_duty(
    inlet: dict[str, float | None],
    outlet: dict[str, float | None],
    side_label: str,
) -> tuple[float, float, str]:
    """Return (delta_h_out_minus_in_w, datum_scale_w, method)."""
    m_in = inlet["m"]
    m_out = outlet["m"]
    t_in = inlet["t"]
    t_out = outlet["t"]
    if m_in is None or m_out is None or t_in is None or t_out is None:
        raise ValueError(f"{side_label} requires finite mass flow and temperature")

    if inlet["h"] is not None and outlet["h"] is not None:
        h_in = inlet["h"]
        h_out = outlet["h"]
        datum = h_in
        q_in = m_in * (h_in - datum)
        q_out = m_out * (h_out - datum)
        delta = q_out - q_in
        scale = abs(m_out * (h_out - h_in))
        if not (math.isfinite(delta) and math.isfinite(scale)):
            raise ValueError(f"{side_label} enthalpy duty overflowed finite range")
        return delta, scale, "enthalpy"

    if inlet["cp"] is not None or outlet["cp"] is not None:
        if inlet["cp"] is not None and outlet["cp"] is not None:
            cp = 0.5 * (inlet["cp"] + outlet["cp"])
        else:
            cp = inlet["cp"] if inlet["cp"] is not None else outlet["cp"]
        if cp is None:
            raise ValueError(f"{side_label} requires finite cp_j_kg_k")
        delta = m_out * cp * (t_out - t_in)
        scale = abs(delta)
        if not (math.isfinite(delta) and math.isfinite(scale)):
            raise ValueError(f"{side_label} cp duty overflowed finite range")
        return delta, scale, "cp_delta_t"

    raise ValueError(
        f"{side_label} requires either enthalpy_j_kg on both inlet/outlet or cp_j_kg_k"
    )


def _side_entropy_rate(
    inlet: dict[str, float | None],
    outlet: dict[str, float | None],
    side_label: str,
    *,
    pressure_in_pa: float | None = None,
    pressure_out_pa: float | None = None,
    r_specific_j_kg_k: float | None = None,
) -> tuple[float, str]:
    """Compute side entropy change rate (W/K).

    Defaults to the incompressible/isobaric model ``m * cp * ln(T_out / T_in)`` when
    explicit ``entropy_j_kg_k`` is absent; adds ``-m * R_s * ln(P_out / P_in)`` when
    ``r_specific_j_kg_k`` and both inlet/outlet pressures are provided.
    """
    m = outlet["m"]
    t_in = inlet["t"]
    t_out = outlet["t"]
    if m is None or t_in is None or t_out is None:
        raise ValueError(f"{side_label} requires finite mass flow and temperature")

    if inlet["s"] is not None and outlet["s"] is not None:
        rate = m * (outlet["s"] - inlet["s"])
        if not math.isfinite(rate):
            raise ValueError(f"{side_label} entropy rate overflowed finite range")
        return rate, "entropy"

    if inlet["cp"] is not None or outlet["cp"] is not None:
        if inlet["cp"] is not None and outlet["cp"] is not None:
            cp = 0.5 * (inlet["cp"] + outlet["cp"])
        else:
            cp = inlet["cp"] if inlet["cp"] is not None else outlet["cp"]
        if cp is None:
            raise ValueError(f"{side_label} requires finite cp_j_kg_k")

        r_s = _optional_finite(r_specific_j_kg_k, f"{side_label}.r_specific_j_kg_k")
        if r_s is not None and r_s <= 0.0:
            raise ValueError(f"{side_label}.r_specific_j_kg_k must be strictly positive (J/(kg*K))")
        if r_s is None:
            in_r = inlet.get("r_s")
            out_r = outlet.get("r_s")
            if in_r is not None and out_r is not None:
                if abs(in_r - out_r) > 1e-9 * max(in_r, out_r, 1.0):
                    raise ValueError(f"{side_label} inlet and outlet r_specific_j_kg_k must match")
                r_s = in_r
            else:
                r_s = in_r if in_r is not None else out_r

        p_in = _optional_finite(pressure_in_pa, f"{side_label}.pressure_in_pa")
        if p_in is not None and p_in <= 0.0:
            raise ValueError(f"{side_label}.pressure_in_pa must be strictly positive (Pa)")
        if p_in is None:
            p_in = inlet.get("p_in") if inlet.get("p_in") is not None else inlet.get("p")

        p_out = _optional_finite(pressure_out_pa, f"{side_label}.pressure_out_pa")
        if p_out is not None and p_out <= 0.0:
            raise ValueError(f"{side_label}.pressure_out_pa must be strictly positive (Pa)")
        if p_out is None:
            p_out = outlet.get("p_out") if outlet.get("p_out") is not None else outlet.get("p")

        if r_s is not None and (p_in is not None) != (p_out is not None):
            raise ValueError(
                f"{side_label} requires both pressure_in_pa and pressure_out_pa "
                "when r_specific_j_kg_k is supplied"
            )

        rate = m * cp * math.log(t_out / t_in)
        method = "cp_ln_t"
        if r_s is not None and p_in is not None and p_out is not None:
            rate = rate - (m * r_s * math.log(p_out / p_in))
            method = "cp_ln_t_ideal_gas"
        if not math.isfinite(rate):
            raise ValueError(f"{side_label} ideal entropy rate overflowed finite range")
        return rate, method

    raise ValueError(
        f"{side_label} requires either entropy_j_kg_k on both inlet/outlet "
        "or cp_j_kg_k for Second-Law check"
    )


def _safe_lmtd(dt1: float, dt2: float) -> float | None:
    if dt1 <= 0.0 or dt2 <= 0.0:
        return None
    hi = max(dt1, dt2)
    if abs(dt1 - dt2) <= 1e-12 * hi:
        return 0.5 * (dt1 + dt2)
    return (dt1 - dt2) / math.log(dt1 / dt2)


def verify_heat_exchanger_2nd_law(
    hot_in: dict[str, Any],
    hot_out: dict[str, Any],
    cold_in: dict[str, Any],
    cold_out: dict[str, Any],
    arrangement: str = "counter-current",
    min_approach_k: float = 0.0,
    heat_loss_w: float = 0.0,
    ambient_temp_k: float = 298.15,
    tolerance: float = DEFAULT_TOLERANCE,
    entropy_tolerance_w_k: float = DEFAULT_TOLERANCE,
) -> dict[str, Any]:
    """Validate a steady-state heat exchanger against First & Second Laws of Thermodynamics."""
    if not isinstance(arrangement, str) or arrangement not in ("counter-current", "co-current"):
        raise ValueError("arrangement must be 'counter-current' or 'co-current'")
    min_app = _finite_number(min_approach_k, "min_approach_k")
    q_loss = _finite_number(heat_loss_w, "heat_loss_w")
    t_amb = _finite_number(ambient_temp_k, "ambient_temp_k")
    tol = _finite_number(tolerance, "tolerance")
    s_tol_abs = _finite_number(entropy_tolerance_w_k, "entropy_tolerance_w_k")
    if min_app < 0.0:
        raise ValueError("min_approach_k must be non-negative")
    if q_loss < 0.0:
        raise ValueError("heat_loss_w must be non-negative")
    if t_amb <= 0.0:
        raise ValueError("ambient_temp_k must be strictly positive (K)")
    if tol <= 0.0 or tol >= 1.0:
        raise ValueError("tolerance must be in (0, 1)")
    if s_tol_abs < 0.0:
        raise ValueError("entropy_tolerance_w_k must be non-negative")

    hi = _parse_hx_stream(hot_in, "hot_in")
    ho = _parse_hx_stream(hot_out, "hot_out")
    ci = _parse_hx_stream(cold_in, "cold_in")
    co = _parse_hx_stream(cold_out, "cold_out")

    if hi["m"] <= 0.0 or ho["m"] <= 0.0 or ci["m"] <= 0.0 or co["m"] <= 0.0:
        raise ValueError("All heat-exchanger stream mass flows must be strictly positive")

    violations: list[str] = []

    hot_mass_rel = abs(hi["m"] - ho["m"]) / max(hi["m"], ho["m"], 1e-12)
    cold_mass_rel = abs(ci["m"] - co["m"]) / max(ci["m"], co["m"], 1e-12)
    if hot_mass_rel >= tol:
        violations.append(f"hot_mass_imbalance:{hot_mass_rel:.3e}")
    if cold_mass_rel >= tol:
        violations.append(f"cold_mass_imbalance:{cold_mass_rel:.3e}")

    delta_hot_w, scale_hot, hot_duty_method = _side_duty(hi, ho, "hot_side")
    delta_cold_w, scale_cold, cold_duty_method = _side_duty(ci, co, "cold_side")

    q_hot_released = -delta_hot_w
    q_cold_absorbed = delta_cold_w
    q_residual = abs(q_hot_released - (q_cold_absorbed + q_loss))
    q_scale = max(scale_hot, scale_cold, abs(q_loss), 1e-12)
    first_law_rel = q_residual / q_scale
    if first_law_rel >= tol:
        violations.append(f"first_law_imbalance:{first_law_rel:.3e}")

    if q_hot_released < -tol * q_scale:
        violations.append(f"reverse_heat_flow_hot:{q_hot_released:.3e}")
    if q_cold_absorbed < -tol * q_scale:
        violations.append(f"reverse_heat_flow_cold:{q_cold_absorbed:.3e}")

    # Pressure-drop sanity (passive exchanger cannot raise pressure).
    if hi["p"] is not None and ho["p"] is not None and ho["p"] > hi["p"] * (1.0 + tol):
        violations.append("hot_side_pressure_gain")
    if ci["p"] is not None and co["p"] is not None and co["p"] > ci["p"] * (1.0 + tol):
        violations.append("cold_side_pressure_gain")

    # Terminal temperature approaches and temperature-cross check.
    if arrangement == "counter-current":
        dt_end1 = hi["t"] - co["t"]
        dt_end2 = ho["t"] - ci["t"]
    else:
        dt_end1 = hi["t"] - ci["t"]
        dt_end2 = ho["t"] - co["t"]
    min_dt = min(dt_end1, dt_end2)

    if min_dt < -1e-9:
        violations.append(f"temperature_cross:{min_dt:.6g}K")
    elif min_dt < min_app - 1e-9:
        violations.append(f"min_approach_violation:{min_dt:.6g}K<{min_app:.6g}K")

    lmtd_k = _safe_lmtd(dt_end1, dt_end2)
    if lmtd_k is not None and not math.isfinite(lmtd_k):
        raise ValueError("lmtd_k overflowed finite range")

    # Second-Law entropy generation rate (incompressible cp*ln(T_out/T_in) by default,
    # or compressible ideal-gas cp*ln(T_out/T_in) - R_s*ln(P_out/P_in)
    # when r_specific_j_kg_k + pressures are provided).
    s_rate_hot, s_method_hot = _side_entropy_rate(hi, ho, "hot_side")
    s_rate_cold, s_method_cold = _side_entropy_rate(ci, co, "cold_side")
    s_rate_amb = q_loss / t_amb
    s_gen = math.fsum((s_rate_hot, s_rate_cold, s_rate_amb))
    s_scale = math.fsum((abs(s_rate_hot), abs(s_rate_cold), abs(s_rate_amb)))
    eff_s_tol = max(s_tol_abs, tol * s_scale)
    if not (
        math.isfinite(dt_end1)
        and math.isfinite(dt_end2)
        and math.isfinite(s_rate_amb)
        and math.isfinite(s_gen)
        and math.isfinite(s_scale)
        and math.isfinite(eff_s_tol)
    ):
        raise ValueError("heat exchanger calculation produced non-finite value")
    if s_gen < -eff_s_tol:
        violations.append(f"second_law_negative_entropy_generation:{s_gen:.6e}W/K")

    if s_method_hot == "cp_ln_t_ideal_gas" or s_method_cold == "cp_ln_t_ideal_gas":
        entropy_assumption = "ideal_gas_compressible"
    elif s_method_hot == "entropy" and s_method_cold == "entropy":
        entropy_assumption = "explicit_entropy"
    else:
        entropy_assumption = "incompressible_cp_ln_t"

    valid = len(violations) == 0
    return {
        "valid": valid,
        "violations": violations,
        "arrangement": arrangement,
        "hot_mass_rel_error": hot_mass_rel,
        "cold_mass_rel_error": cold_mass_rel,
        "q_hot_w": q_hot_released,
        "q_cold_w": q_cold_absorbed,
        "heat_loss_w": q_loss,
        "first_law_residual_w": q_residual,
        "first_law_rel_error": first_law_rel,
        "dt_end1_k": dt_end1,
        "dt_end2_k": dt_end2,
        "min_approach_actual_k": min_dt,
        "min_approach_required_k": min_app,
        "lmtd_k": lmtd_k,
        "entropy_generation_w_k": s_gen,
        "entropy_tolerance_w_k": eff_s_tol,
        "entropy_assumption": entropy_assumption,
        "duty_methods": {"hot": hot_duty_method, "cold": cold_duty_method},
        "entropy_methods": {"hot": s_method_hot, "cold": s_method_cold},
        "tolerance": tol,
    }


def verify_carnot_bound(
    t_hot_k: float,
    t_cold_k: float,
    actual: float,
    mode: str = "engine",
    tolerance: float = DEFAULT_TOLERANCE,
) -> dict[str, Any]:
    """Check heat-engine efficiency or refrigerator/heat-pump COP against Carnot limit."""
    th = _finite_number(t_hot_k, "t_hot_k")
    tc = _finite_number(t_cold_k, "t_cold_k")
    act = _finite_number(actual, "actual")
    tol = _finite_number(tolerance, "tolerance")
    if th <= 0.0 or tc <= 0.0:
        raise ValueError("Temperatures must be strictly positive (K)")
    if th <= tc:
        raise ValueError("t_hot_k must be strictly greater than t_cold_k")
    if tol < 0.0:
        raise ValueError("tolerance must be non-negative")

    if mode == "engine":
        limit = 1.0 - (tc / th)
    elif mode == "refrigerator":
        limit = tc / (th - tc)
    elif mode == "heat_pump":
        limit = th / (th - tc)
    else:
        raise ValueError("mode must be 'engine', 'refrigerator', or 'heat_pump'")
    if not math.isfinite(limit):
        raise ValueError("Carnot limit overflowed finite range")
    bound = limit * (1.0 + tol) + tol
    if not math.isfinite(bound):
        raise ValueError("Carnot tolerance bound overflowed finite range")

    violations: list[str] = []
    if act < 0.0:
        violations.append("negative_performance")
    if act > bound:
        violations.append(f"carnot_limit_exceeded:{act:.6g}>{limit:.6g}")

    frac = (act / limit) if limit > 0 else None
    if frac is not None and not math.isfinite(frac):
        raise ValueError("fraction_of_carnot overflowed finite range")

    return {
        "valid": len(violations) == 0,
        "mode": mode,
        "t_hot_k": th,
        "t_cold_k": tc,
        "actual": act,
        "max_reversible": limit,
        "fraction_of_carnot": frac,
        "violations": violations,
    }


def grade_heat_exchanger_physics(
    hot_in: dict[str, Any],
    hot_out: dict[str, Any],
    cold_in: dict[str, Any],
    cold_out: dict[str, Any],
    **kwargs: Any,
) -> dict[str, Any]:
    """Return a deterministic score in [0, 1] and itemized verdict for a heat exchanger."""
    res = verify_heat_exchanger_2nd_law(hot_in, hot_out, cold_in, cold_out, **kwargs)
    check_keys = [
        "mass_hot",
        "mass_cold",
        "first_law",
        "heat_direction",
        "pressure_drop",
        "temperature_approach",
        "second_law_entropy",
    ]
    failed = set()
    for v in res["violations"]:
        if v.startswith("hot_mass_"):
            failed.add("mass_hot")
        elif v.startswith("cold_mass_"):
            failed.add("mass_cold")
        elif v.startswith("first_law_"):
            failed.add("first_law")
        elif v.startswith("reverse_heat_flow_"):
            failed.add("heat_direction")
        elif v.endswith("_pressure_gain"):
            failed.add("pressure_drop")
        elif v.startswith("temperature_cross") or v.startswith("min_approach_violation"):
            failed.add("temperature_approach")
        elif v.startswith("second_law_"):
            failed.add("second_law_entropy")
    checks = {k: (k not in failed) for k in check_keys}
    score = sum(1 for ok in checks.values() if ok) / len(check_keys)
    return {**res, "checks": checks, "score": score}
