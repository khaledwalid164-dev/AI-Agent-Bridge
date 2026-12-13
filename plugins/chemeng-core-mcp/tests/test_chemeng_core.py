import os
import shutil
import tempfile
import unittest
from pathlib import Path
import importlib.util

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
        # External review: same residual must get same verdict at any datum.
        for shift in (0.0, 100000.0):
            with self.assertRaises(ValueError):
                SERVER.verify_mass_energy_balance(
                    inlet_streams=[{"mass_flow_kg_s": 2.0, "enthalpy_j_kg": shift}],
                    outlet_streams=[{"mass_flow_kg_s": 2.0, "enthalpy_j_kg": shift + 0.0005}],
                )
        res = SERVER.verify_mass_energy_balance(
            inlet_streams=[{"mass_flow_kg_s": 2.0, "enthalpy_j_kg": 100000.0}],
            outlet_streams=[{"mass_flow_kg_s": 2.0, "enthalpy_j_kg": 110000.0}],
            heat_duty_w=20000.0,
        )
        self.assertTrue(res["closed"])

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

    def test_reactor_rejects_non_finite_values_and_empty_strings(self):
        for value in (float("nan"), float("inf")):
            with self.subTest(value=value), self.assertRaises(ValueError):
                SERVER.reactor_ignition_delay("h2o2.yaml", "H2:2, O2:1", value, 101325.0)
        for mechanism, composition in (("", "H2:2"), ("   ", "H2:2"), ("h2o2.yaml", ""), ("h2o2.yaml", "   ")):
            with self.subTest(mechanism=mechanism, composition=composition), self.assertRaises(ValueError):
                SERVER.reactor_ignition_delay(mechanism, composition, 1200.0, 101325.0)

    def test_reactor_ignition_delay_samples_reactor_state(self):
        import importlib.util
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

    def test_live_scientific_packages_and_mcp_server_when_installed(self):
        import importlib.util
        if importlib.util.find_spec("CoolProp"):
            res = SERVER.thermo_flash("Water", 300.0, 101325.0)
            self.assertEqual(res["backend"], "CoolProp")
            self.assertGreater(res["density_kg_m3"], 990.0)
        if importlib.util.find_spec("chemicals"):
            chem = SERVER.chemical_identifiers("water")
            self.assertEqual(chem["cas"], "7732-18-5")

    def test_mass_energy_and_chemicals_reject_non_finite_or_blank(self):
        with self.assertRaises(ValueError):
            SERVER.verify_mass_energy_balance(
                inlet_streams=[{"mass_flow_kg_s": float("nan"), "enthalpy_j_kg": 100.0}],
                outlet_streams=[{"mass_flow_kg_s": 1.0, "enthalpy_j_kg": 100.0}],
            )
        with self.assertRaises(ValueError):
            SERVER.chemical_identifiers("   ")
            with self.assertRaises(ValueError):
                SERVER.chemical_identifiers("__nonexistent_chemical_xyz__")
        if importlib.util.find_spec("fastmcp"):
            mcp = SERVER.build_mcp_server()
            self.assertEqual(mcp.name, "chemeng-core-mcp")


if __name__ == "__main__":
    unittest.main()
