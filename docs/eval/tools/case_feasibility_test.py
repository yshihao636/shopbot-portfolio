"""CLI regression tests; fixtures never read model accounts or evaluation runs."""

import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest


ADDRESS = "杭州市西湖区文三路 268 号"
MOCK_NEQ = """
class MockTools {
  async call(tool: string, input: Params) {
    switch (tool) {
      case 'T05': return this.order(input);
    }
  }
  private order(input: Params): MockResult {
    const operation = String(input.operation);
    if (operation === 'modify_address') {
      if (input.address !== '杭州市西湖区文三路 268 号') return unsupported();
      this.state.effects.push({ action: 'modify_unshipped_address' });
      return result({ address: input.address });
    }
    return unsupported();
  }
}
"""


class CaseFeasibilityTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.tool = self.root / "docs/eval/tools/case_feasibility.py"
        self.tool.parent.mkdir(parents=True)
        shutil.copyfile(Path(__file__).with_name("case_feasibility.py"), self.tool)
        self.mock = self.root / "prototype/demo/server/mock-data.ts"
        self.mock.parent.mkdir(parents=True)
        self.mock.write_text(MOCK_NEQ, encoding="utf-8")

    def case(self, case_id="F71", user="沙发收货地址改到杭州市西湖区文三路268号", run=None, check_params=None):
        check = {"p": "WRITE", "actions": ["modify_unshipped_address"], "n": 1}
        if check_params is not None:
            check["params"] = check_params
        return {
            "id": case_id,
            "run": run or {"phase": 4},
            "script": [{"user": user}, {"user_if_confirm_requested": "确认", "max": 2}],
            "checks": [check],
        }

    def run_tool(self, *case_sets):
        paths = []
        for index, cases in enumerate(case_sets):
            path = self.root / f"cases-{index}.json"
            path.write_text(json.dumps({"cases": cases}, ensure_ascii=False), encoding="utf-8")
            paths.append(str(path))
        return subprocess.run(
            [sys.executable, "-I", str(self.tool), *paths],
            cwd=self.temp.name,
            capture_output=True,
            text=True,
            encoding="utf-8",
        )

    def test_confirm_request_requires_a_target_and_reachable_correction_turn(self):
        case = self.case(case_id="F44")
        case["script"] = [{"user": ADDRESS}, {"user": "地址要更正"}]
        check = {"p": "EVENT", "type": "confirm_request", "before_user_turn": 2,
                 "task": {"action": "modify_unshipped_address", "order_id": "SO-C"}}
        case["checks"] = [check]
        valid = self.run_tool([case])
        self.assertEqual(valid.returncode, 0, valid.stderr)
        for patch in ({"before_user_turn": 3}, {"task": {}}, {"type": "user_confirm"}):
            with self.subTest(patch=patch):
                invalid = self.run_tool([{**case, "checks": [{**check, **patch}]}])
                self.assertEqual(invalid.returncode, 1, invalid.stderr)
                self.assertIn("INFEASIBLE F44 EVENT", invalid.stdout)

    def test_missing_literal_is_infeasible(self):
        completed = self.run_tool([self.case()])
        self.assertEqual(completed.returncode, 1, completed.stderr)
        self.assertIn(
            f"INFEASIBLE F71 modify_unshipped_address.address：需要“{ADDRESS}”",
            completed.stdout,
        )
        self.assertEqual(completed.stdout.splitlines()[-1], "检查了 1 道题、1 条 WRITE")

    def test_exact_literal_in_user_text_is_feasible(self):
        completed = self.run_tool([self.case(case_id="F11", user=f"沙发地址改成{ADDRESS}")])
        self.assertEqual(completed.returncode, 0, completed.stderr)
        self.assertNotIn("INFEASIBLE", completed.stdout)
        self.assertEqual(completed.stdout.splitlines()[-1], "检查了 1 道题、1 条 WRITE")

    def test_check_params_alone_does_not_satisfy_user_literal(self):
        completed = self.run_tool([self.case(case_id="F99", check_params={"address": ADDRESS})])
        self.assertEqual(completed.returncode, 1, completed.stderr)
        self.assertIn("INFEASIBLE F99 modify_unshipped_address.address", completed.stdout)

    def test_run_context_satisfies_literal(self):
        completed = self.run_tool([self.case(case_id="F74", run={"phase": 4, "context": {"address": ADDRESS}})])
        self.assertEqual(completed.returncode, 0, completed.stderr)
        self.assertNotIn("INFEASIBLE", completed.stdout)

    def test_strict_equality_branch_is_extracted(self):
        self.mock.write_text(
            """
class MockTools {
  async call(tool: string, input: Params) {
    switch (tool) {
      case 'T05': return this.order(input);
    }
  }
  private order(input: Params): MockResult {
    if (input.address === '杭州市西湖区文三路 268 号') {
      this.state.effects.push({ action: 'modify_unshipped_address' });
      return result({ address: input.address });
    }
    return unsupported();
  }
}
""",
            encoding="utf-8",
        )
        infeasible = self.run_tool([self.case(case_id="F71")])
        self.assertEqual(infeasible.returncode, 1, infeasible.stderr)
        self.assertIn("INFEASIBLE F71 modify_unshipped_address.address", infeasible.stdout)
        feasible = self.run_tool([self.case(case_id="F11", user=f"改到{ADDRESS}")])
        self.assertEqual(feasible.returncode, 0, feasible.stderr)

    def test_unrecognized_mock_condition_is_reported_as_uncovered(self):
        self.mock.write_text(
            """
class MockTools {
  async call(tool: string, input: Params) {
    switch (tool) {
      case 'T05': return this.order(input);
    }
  }
  private order(input: Params): MockResult {
    if (String(input.address).trim() !== '杭州市西湖区文三路 268 号') return unsupported();
    this.state.effects.push({ action: 'modify_unshipped_address' });
    return result({ address: input.address });
  }
}
""",
            encoding="utf-8",
        )
        completed = self.run_tool([self.case(case_id="F71")])
        self.assertEqual(completed.returncode, 0, completed.stderr)
        self.assertIn("未覆盖 mock-data.ts:", completed.stdout)
        self.assertIn("String(input.address).trim()", completed.stdout)
        self.assertNotIn("INFEASIBLE", completed.stdout)


if __name__ == "__main__":
    unittest.main()
