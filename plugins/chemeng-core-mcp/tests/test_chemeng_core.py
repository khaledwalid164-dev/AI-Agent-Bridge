import importlib.util
import shutil
import sys
import tempfile
import types
import unittest
from pathlib import Path

SERVER_PATH = Path(__file__).resolve().parents[1] / "server.py"
SPEC = importlib.util.spec_from_file_location("chemeng_server", SERVER_PATH)
SERVER = importlib.util.module_from_spec(SPEC)
assert SPEC and SPEC.loader
SPEC.loader.exec_module(SERVER)


class ChemEngClosureTests(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="chemeng-test-"))
        SERVER.RUNS_DIR = self.tmp

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_mass_energy_balance_closes_within_tolerance(self):
        res = SERVER.verify_mass_energy_balance(
            inlet_streams=[{"mass_flow_kg_s": 2.0, "enthalpy_j_kg": 420000.0}],
            outlet_streams=[{"mass_flow_kg_s": 2.0, "enthalpy_j_kg": 520000.0}],
            heat_duty_w=200000.0,
            work_power_w=0.0,
        )
        self.assertTrue(res["closed"])
        self.assertLess(res["mass_relative_error"], 1e-6)
        self.assertLess(res["energy_relative_error"], 1e-6)
        self.assertTrue(Path(res["artifact_path"]).exists())

    def test_mass_energy_balance_rejects_unclosed_system(self):
        with self.assertRaises(ValueError):
            SERVER.verify_mass_energy_balance(
                inlet_streams=[{"mass_flow_kg_s": 2.0, "enthalpy_j_kg": 420000.0}],
                outlet_streams=[{"mass_flow_kg_s": 1.9, "enthalpy_j_kg": 520000.0}],
                heat_duty_w=200000.0,
            )

    def test_balance_verdict_is_enthalpy_reference_invariant(self):
        # External review: same residual must get same verdict at any datum, including huge datums.
        for shift in (0.0, 100000.0, 1e12):
            with self.subTest(shift=shift), self.assertRaises(ValueError):
                SERVER.verify_mass_energy_balance(
                    inlet_streams=[{"mass_flow_kg_s": 2.0, "enthalpy_j_kg": shift}],
                    outlet_streams=[{"mass_flow_kg_s": 2.0, "enthalpy_j_kg": shift + 0.0005}],
                )
        res = SERVER.verify_mass_energy_balance(
            inlet_streams=[{"mass_flow_kg_s": 2.0, "enthalpy_j_kg": 1e12}],
            outlet_streams=[{"mass_flow_kg_s": 2.0, "enthalpy_j_kg": 1e12 + 10000.0}],
            heat_duty_w=20000.0,
        )
        self.assertTrue(res["closed"])
        self.assertAlmostEqual(res["energy_residual_w"], 0.0, places=6)

    def test_finite_number_rejects_booleans(self):
        for val in (True, False):
            with self.subTest(val=val), self.assertRaises(ValueError):
                SERVER._finite_number(val, "x")
        with self.assertRaises(ValueError):
            SERVER.verify_mass_energy_balance(
                inlet_streams=[{"mass_flow_kg_s": True, "enthalpy_j_kg": 100.0}],
                outlet_streams=[{"mass_flow_kg_s": 1.0, "enthalpy_j_kg": 100.0}],
            )
        with self.assertRaises(ValueError):
            SERVER.thermo_flash("Water", True, 101325.0)
        with self.assertRaises(ValueError):
            SERVER.reactor_ignition_delay("h2o2.yaml", "H2:2, O2:1", True, 101325.0)

    def test_mass_and_mole_fractions_and_species_closure(self):
        # Closed species balance succeeds
        res = SERVER.verify_mass_energy_balance(
            inlet_streams=[
                {"mass_flow_kg_s": 1.0, "enthalpy_j_kg": 1000.0, "mass_fractions": {"A": 0.6, "B": 0.4}},
                {"mass_flow_kg_s": 1.0, "enthalpy_j_kg": 1000.0, "mass_fractions": {"A": 0.2, "B": 0.8}},
            ],
            outlet_streams=[
                {"mass_flow_kg_s": 2.0, "enthalpy_j_kg": 1000.0, "mass_fractions": {"A": 0.4, "B": 0.6}},
            ],
        )
        self.assertTrue(res["closed"])

        # Fractions not summing to 1.0 rejected
        with self.assertRaises(ValueError):
            SERVER.verify_mass_energy_balance(
                inlet_streams=[{"mass_flow_kg_s": 1.0, "enthalpy_j_kg": 1000.0, "mass_fractions": {"A": 0.6, "B": 0.3}}],
                outlet_streams=[{"mass_flow_kg_s": 1.0, "enthalpy_j_kg": 1000.0, "mass_fractions": {"A": 0.6, "B": 0.4}}],
            )
        with self.assertRaises(ValueError):
            SERVER.verify_mass_energy_balance(
                inlet_streams=[{"mass_flow_kg_s": 1.0, "enthalpy_j_kg": 1000.0, "mole_fractions": {"A": 0.7, "B": 0.5}}],
                outlet_streams=[{"mass_flow_kg_s": 1.0, "enthalpy_j_kg": 1000.0}],
            )

        # Unclosed species mass balance rejected even when total mass closes
        with self.assertRaises(ValueError):
            SERVER.verify_mass_energy_balance(
                inlet_streams=[{"mass_flow_kg_s": 2.0, "enthalpy_j_kg": 1000.0, "mass_fractions": {"A": 0.5, "B": 0.5}}],
                outlet_streams=[{"mass_flow_kg_s": 2.0, "enthalpy_j_kg": 1000.0, "mass_fractions": {"A": 0.6, "B": 0.4}}],
            )

    def test_degenerate_and_unverifiable_inputs_rejected(self):
        # Zero-flow closure is degenerate, not closed.
        with self.assertRaises(ValueError):
            SERVER.verify_mass_energy_balance(
                inlet_streams=[{"mass_flow_kg_s": 0.0, "enthalpy_j_kg": 9999.0}],
                outlet_streams=[{"mass_flow_kg_s": 0.0, "enthalpy_j_kg": -9999.0}])
        # Mole fractions cannot be closure-verified without molar masses.
        with self.assertRaises(ValueError):
            SERVER.verify_mass_energy_balance(
                inlet_streams=[{"mass_flow_kg_s": 1.0, "enthalpy_j_kg": 1.0, "mole_fractions": {"A": 1.0}}],
                outlet_streams=[{"mass_flow_kg_s": 1.0, "enthalpy_j_kg": 1.0}])
        # Duplicate species after stripping, string numbers, missing keys.
        for bad in ({"H2": 0.5, " H2 ": 0.5},):
            with self.assertRaises(ValueError):
                SERVER._validate_composition_fractions(bad, "mass_fractions")
        for val in ("1e3", None, [1]):
            with self.assertRaises(ValueError):
                SERVER._finite_number(val, "x")
        with self.assertRaises(ValueError):
            SERVER.verify_mass_energy_balance(
                inlet_streams=[{"enthalpy_j_kg": 1.0}],
                outlet_streams=[{"mass_flow_kg_s": 1.0, "enthalpy_j_kg": 1.0}])

    def test_thermo_flash_rejects_non_positive_si(self):
        with self.assertRaises(ValueError):
            SERVER.thermo_flash("Water", -10.0, 101325.0)

    def test_thermo_flash_rejects_non_finite_values_and_empty_fluid(self):
        for value in (float("nan"), float("inf")):
            with self.subTest(value=value), self.assertRaises(ValueError):
                SERVER.thermo_flash("Water", value, 101325.0)
        for fluid in ("", "   "):
            with self.subTest(fluid=fluid), self.assertRaises(ValueError):
                SERVER.thermo_flash(fluid, 300.0, 101325.0)

    def test_reactor_rejects_path_traversal_and_unlisted_mechanisms(self):
        for bad in ("../etc/passwd", "/etc/passwd", r"..\secret.yaml", "custom_unlisted.yaml", "", "   "):
            with self.subTest(mechanism=bad), self.assertRaises(ValueError):
                SERVER.reactor_ignition_delay(bad, "H2:2, O2:1", 1200.0, 101325.0)

    def test_reactor_rejects_non_finite_values_and_empty_strings(self):
        for value in (float("nan"), float("inf")):
            with self.subTest(value=value), self.assertRaises(ValueError):
                SERVER.reactor_ignition_delay("h2o2.yaml", "H2:2, O2:1", value, 101325.0)
        for mechanism, composition in (("", "H2:2"), ("   ", "H2:2"), ("h2o2.yaml", ""), ("h2o2.yaml", "   ")):
            with self.subTest(mechanism=mechanism, composition=composition), self.assertRaises(ValueError):
                SERVER.reactor_ignition_delay(mechanism, composition, 1200.0, 101325.0)

    def test_reactor_sub_picosecond_dt_and_end_time_interpolation(self):
        # Verify dt is NOT clamped to 1e-12 and final_temp is linearly interpolated at end_time_s
        fake_ct = types.ModuleType("cantera")

        class FakeGas:
            def __init__(self, mech):
                self.mech = mech
                self.T = 1000.0

            @property
            def TPX(self):
                return (self.T, 101325.0, "")

            @TPX.setter
            def TPX(self, val):
                self.T = val[0]

        class FakeReactor:
            def __init__(self, gas, clone=True):
                self.phase = gas

        class FakeNet:
            def __init__(self, reactors):
                self.reactor = reactors[0]
                self.time = 0.0
                # Step 1: sub-picosecond step (1e-15 s) with +1e-10 K -> dT/dt = 1e5 K/s (would be 100 K/s if clamped to 1e-12)
                # Step 2: overshoot end_time_s=0.005 to t=0.010 with T rising linearly from 1000.0 to 2000.0
                self._steps = [
                    (1e-15, 1000.0 + 1e-10),
                    (0.010, 2000.0),
                ]
                self._idx = 0

            def step(self):
                t, temp = self._steps[self._idx]
                self._idx += 1
                self.time = t
                self.reactor.phase.T = temp
                return t

        fake_ct.Solution = FakeGas
        fake_ct.IdealGasConstPressureReactor = FakeReactor
        fake_ct.ReactorNet = FakeNet

        prev = sys.modules.get("cantera")
        sys.modules["cantera"] = fake_ct
        try:
            res = SERVER.reactor_ignition_delay("h2o2.yaml", "H2:2, O2:1", 1000.0, 101325.0, 0.005)
        finally:
            if prev is None:
                sys.modules.pop("cantera", None)
            else:
                sys.modules["cantera"] = prev

        # Without 1e-12 clamp, step 1 dT/dt is ~1e5 K/s; step 2 dT/dt is ~1e5 K/s
        self.assertGreater(res["max_dtemp_dt_k_s"], 5e4)
        # Linear interpolation at end_time_s=0.005 between (1e-15, 1000) and (0.010, 2000) -> ~1500 K
        self.assertAlmostEqual(res["final_temp_k"], 1500.0, places=2)
        self.assertLessEqual(res["ignition_delay_s"], 0.005)

    def test_reactor_ignition_delay_samples_reactor_state(self):
        if not importlib.util.find_spec("cantera"):
            self.skipTest("Cantera is not installed")

        result = SERVER.reactor_ignition_delay(
            "h2o2.yaml", "H2:2, O2:1, N2:3.76", 1200.0, 101325.0, 0.005
        )
        self.assertEqual(result["backend"], "Cantera")
        self.assertGreater(result["final_temp_k"], result["initial_temp_k"] + 200.0)
        self.assertTrue(result["ignited"])

    def test_concurrent_artifacts_have_unique_paths(self):
        p1 = SERVER._write_run_artifact("flash", {"i": 1})
        p2 = SERVER._write_run_artifact("flash", {"i": 2})
        self.assertNotEqual(p1, p2)
        self.assertTrue(Path(p1).exists() and Path(p2).exists())
        self.assertEqual(list(self.tmp.glob("*.tmp")), [])

    def test_default_runs_dir_is_platform_appropriate(self):
        if SERVER.os.name == "nt":
            self.assertEqual(SERVER._default_runs_dir(), Path(r"E:\AI-Workspace\chemeng-runs"))
        else:
            self.assertEqual(SERVER._default_runs_dir(), Path(tempfile.gettempdir()) / "chemeng-runs")

    def test_live_coolprop_when_installed(self):
        if not importlib.util.find_spec("CoolProp"):
            self.skipTest("CoolProp is not installed")
        res = SERVER.thermo_flash("Water", 300.0, 101325.0)
        self.assertEqual(res["backend"], "CoolProp")
        self.assertGreater(res["density_kg_m3"], 990.0)

    def test_live_chemicals_when_installed(self):
        if not importlib.util.find_spec("chemicals"):
            self.skipTest("chemicals is not installed")
        chem = SERVER.chemical_identifiers("water")
        self.assertEqual(chem["cas"], "7732-18-5")
        with self.assertRaises(ValueError):
            SERVER.chemical_identifiers("__nonexistent_chemical_xyz__")

    def test_live_fastmcp_when_installed(self):
        if not importlib.util.find_spec("fastmcp"):
            self.skipTest("fastmcp is not installed")
        mcp = SERVER.build_mcp_server()
        self.assertEqual(mcp.name, "chemeng-core-mcp")

    def test_mass_energy_and_chemicals_reject_non_finite_or_blank(self):
        with self.assertRaises(ValueError):
            SERVER.verify_mass_energy_balance(
                inlet_streams=[{"mass_flow_kg_s": float("nan"), "enthalpy_j_kg": 100.0}],
                outlet_streams=[{"mass_flow_kg_s": 1.0, "enthalpy_j_kg": 100.0}],
            )
        with self.assertRaises(ValueError):
            SERVER.chemical_identifiers("   ")

    def test_balance_result_carries_reproducibility_record(self):
        # C18: composition/inputs, input hash, backend, duration recorded.
        res = SERVER.verify_mass_energy_balance(
            inlet_streams=[{"mass_flow_kg_s": 1.0, "enthalpy_j_kg": 100.0,
                            "mass_fractions": {"H2": 0.5, "O2": 0.5}}],
            outlet_streams=[{"mass_flow_kg_s": 1.0, "enthalpy_j_kg": 100.0,
                             "mass_fractions": {"H2": 0.5, "O2": 0.5}}],
        )
        rec = res["reproducibility"]
        self.assertEqual(rec["kind"], "balance")
        self.assertEqual(rec["backend"], "analytic")
        self.assertEqual(len(rec["input_sha256"]), 64)
        self.assertGreaterEqual(rec["duration_s"], 0.0)
        self.assertEqual(rec["inputs"]["inlet_streams"][0]["mass_fractions"], {"H2": 0.5, "O2": 0.5})
        # Different composition -> different input hash.
        res2 = SERVER.verify_mass_energy_balance(
            inlet_streams=[{"mass_flow_kg_s": 1.0, "enthalpy_j_kg": 100.0,
                            "mass_fractions": {"H2": 0.25, "O2": 0.75}}],
            outlet_streams=[{"mass_flow_kg_s": 1.0, "enthalpy_j_kg": 100.0,
                             "mass_fractions": {"H2": 0.25, "O2": 0.75}}],
        )
        self.assertNotEqual(rec["input_sha256"], res2["reproducibility"]["input_sha256"])


if __name__ == "__main__":
    unittest.main()
