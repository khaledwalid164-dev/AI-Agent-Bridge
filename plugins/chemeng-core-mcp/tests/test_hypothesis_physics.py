"""Hypothesis property-based fuzz tests for chemeng_physics_grader.py."""

from __future__ import annotations

import math
import sys
import unittest
from pathlib import Path

try:
    import hypothesis  # noqa: F401
    from hypothesis import given, settings
    from hypothesis import strategies as st

    _HAS_HYPOTHESIS = True
except ImportError:
    _HAS_HYPOTHESIS = False

if not _HAS_HYPOTHESIS:

    class TestHypothesisPhysicsSkipped(unittest.TestCase):
        @unittest.skip("optional dependency 'pytest'/'hypothesis' not installed")
        def test_hypothesis_physics_unavailable(self) -> None:
            pass
else:
    PKG_DIR = Path(__file__).resolve().parents[1]
    if str(PKG_DIR) not in sys.path:
        sys.path.insert(0, str(PKG_DIR))

    from chemeng_physics_grader import (  # noqa: E402
        grade_heat_exchanger_physics,
        verify_carnot_bound,
        verify_heat_exchanger_2nd_law,
    )

    _POS_FLOW = st.floats(min_value=0.05, max_value=50.0, allow_nan=False, allow_infinity=False)
    _TEMP_K = st.floats(min_value=200.0, max_value=1500.0, allow_nan=False, allow_infinity=False)
    _CP_VAL = st.floats(min_value=200.0, max_value=8000.0, allow_nan=False, allow_infinity=False)
    _PRESS_PA = st.floats(min_value=1e4, max_value=5e6, allow_nan=False, allow_infinity=False)

    def _assert_all_floats_finite(obj: object) -> None:
        if isinstance(obj, float):
            assert math.isfinite(obj), f"non-finite float observed: {obj}"
        elif isinstance(obj, dict):
            for v in obj.values():
                _assert_all_floats_finite(v)
        elif isinstance(obj, (list, tuple)):
            for v in obj:
                _assert_all_floats_finite(v)

    @settings(max_examples=80, deadline=None)
    @given(
        m_hot=_POS_FLOW,
        m_cold=_POS_FLOW,
        t_hot_in=_TEMP_K,
        dt_hot=st.floats(min_value=1.0, max_value=300.0, allow_nan=False, allow_infinity=False),
        t_cold_in=_TEMP_K,
        dt_cold=st.floats(min_value=1.0, max_value=300.0, allow_nan=False, allow_infinity=False),
        cp_hot=_CP_VAL,
        cp_cold=_CP_VAL,
        p_hot_in=_PRESS_PA,
        p_hot_out=_PRESS_PA,
        arrangement=st.sampled_from(["counter-current", "co-current"]),
        heat_loss_w=st.floats(min_value=0.0, max_value=5e4, allow_nan=False, allow_infinity=False),
    )
    def test_hx_physics_finiteness_and_second_law(
        m_hot: float,
        m_cold: float,
        t_hot_in: float,
        dt_hot: float,
        t_cold_in: float,
        dt_cold: float,
        cp_hot: float,
        cp_cold: float,
        p_hot_in: float,
        p_hot_out: float,
        arrangement: str,
        heat_loss_w: float,
    ) -> None:
        t_hot_out = max(10.0, t_hot_in - dt_hot)
        t_cold_out = t_cold_in + dt_cold
        hot_in = {
            "mass_flow_kg_s": m_hot,
            "temp_k": t_hot_in,
            "cp_j_kg_k": cp_hot,
            "pressure_pa": p_hot_in,
        }
        hot_out = {
            "mass_flow_kg_s": m_hot,
            "temp_k": t_hot_out,
            "cp_j_kg_k": cp_hot,
            "pressure_pa": p_hot_out,
        }
        cold_in = {"mass_flow_kg_s": m_cold, "temp_k": t_cold_in, "cp_j_kg_k": cp_cold}
        cold_out = {"mass_flow_kg_s": m_cold, "temp_k": t_cold_out, "cp_j_kg_k": cp_cold}

        res = verify_heat_exchanger_2nd_law(
            hot_in,
            hot_out,
            cold_in,
            cold_out,
            arrangement=arrangement,
            heat_loss_w=heat_loss_w,
        )
        _assert_all_floats_finite(res)

        if res["valid"]:
            assert res["entropy_generation_w_k"] >= -res["entropy_tolerance_w_k"]
            assert res["first_law_rel_error"] < res["tolerance"]
            assert res["min_approach_actual_k"] >= res["min_approach_required_k"] - 1e-9

        graded = grade_heat_exchanger_physics(
            hot_in,
            hot_out,
            cold_in,
            cold_out,
            arrangement=arrangement,
            heat_loss_w=heat_loss_w,
        )
        _assert_all_floats_finite(graded)
        assert 0.0 <= graded["score"] <= 1.0

    @settings(max_examples=80, deadline=None)
    @given(
        m_hot=_POS_FLOW,
        t_hot_in=st.floats(min_value=450.0, max_value=900.0, allow_nan=False, allow_infinity=False),
        q_frac=st.floats(min_value=0.05, max_value=0.45, allow_nan=False, allow_infinity=False),
        t_cold_in=st.floats(
            min_value=250.0, max_value=360.0, allow_nan=False, allow_infinity=False
        ),
        cp=_CP_VAL,
        c_ratio=st.floats(min_value=0.5, max_value=2.0, allow_nan=False, allow_infinity=False),
    )
    def test_hx_first_law_closed_counter_current_obeys_second_law(
        m_hot: float,
        t_hot_in: float,
        q_frac: float,
        t_cold_in: float,
        cp: float,
        c_ratio: float,
    ) -> None:
        dt_hot = (t_hot_in - t_cold_in) * q_frac
        t_hot_out = t_hot_in - dt_hot
        m_cold = m_hot * c_ratio
        t_cold_out = t_cold_in + (m_hot * dt_hot) / m_cold
        hot_in = {"mass_flow_kg_s": m_hot, "temp_k": t_hot_in, "cp_j_kg_k": cp}
        hot_out = {"mass_flow_kg_s": m_hot, "temp_k": t_hot_out, "cp_j_kg_k": cp}
        cold_in = {"mass_flow_kg_s": m_cold, "temp_k": t_cold_in, "cp_j_kg_k": cp}
        cold_out = {"mass_flow_kg_s": m_cold, "temp_k": t_cold_out, "cp_j_kg_k": cp}

        res = verify_heat_exchanger_2nd_law(
            hot_in, hot_out, cold_in, cold_out, arrangement="counter-current"
        )
        _assert_all_floats_finite(res)
        assert res["first_law_rel_error"] < 1e-6
        if res["min_approach_actual_k"] > 0.0:
            assert res["entropy_generation_w_k"] >= -res["entropy_tolerance_w_k"]

    @settings(max_examples=80, deadline=None)
    @given(
        t_cold=st.floats(min_value=50.0, max_value=600.0, allow_nan=False, allow_infinity=False),
        dt=st.floats(min_value=1.0, max_value=1200.0, allow_nan=False, allow_infinity=False),
        actual=st.floats(min_value=-1.0, max_value=25.0, allow_nan=False, allow_infinity=False),
        mode=st.sampled_from(["engine", "refrigerator", "heat_pump"]),
        tolerance=st.floats(min_value=0.0, max_value=0.05, allow_nan=False, allow_infinity=False),
    )
    def test_carnot_bound_finiteness_and_second_law(
        t_cold: float,
        dt: float,
        actual: float,
        mode: str,
        tolerance: float,
    ) -> None:
        t_hot = t_cold + dt
        res = verify_carnot_bound(t_hot, t_cold, actual, mode=mode, tolerance=tolerance)
        _assert_all_floats_finite(res)
        bound = res["max_reversible"] * (1.0 + tolerance) + tolerance
        if actual < 0.0 or actual > bound:
            assert res["valid"] is False
        else:
            assert res["valid"] is True
