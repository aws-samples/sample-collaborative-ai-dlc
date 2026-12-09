"""Automated tests for cli.py (NFR3).

Covers each FR2 arithmetic operation, each FR3 error path, and FR1 REPL
lifecycle/quit/empty-input behavior from the `requirements` artifact.
Run with: python3 -m unittest discover -s calculator -p "test_cli.py" -v
"""

import unittest

from cli import CalculatorError, evaluate, format_result, run_repl


class EvaluateArithmeticTests(unittest.TestCase):
    """FR2.1-FR2.4: the four arithmetic operations, happy path."""

    def test_addition(self):
        self.assertEqual(evaluate("5 + 3"), 8)

    def test_subtraction(self):
        self.assertEqual(evaluate("5 - 3"), 2)

    def test_multiplication(self):
        self.assertEqual(evaluate("5 * 3"), 15)

    def test_division(self):
        self.assertEqual(evaluate("6 / 3"), 2)


class EvaluateErrorPathTests(unittest.TestCase):
    """FR3.1-FR3.3, plus the FR1.2 input-shape contract."""

    def test_division_by_zero(self):
        with self.assertRaises(CalculatorError) as ctx:
            evaluate("10 / 0")
        self.assertIn("divide by zero", str(ctx.exception))

    def test_non_numeric_operand(self):
        with self.assertRaises(CalculatorError) as ctx:
            evaluate("five + 3")
        self.assertIn("'five'", str(ctx.exception))
        self.assertIn("not a number", str(ctx.exception))

    def test_unrecognized_operator(self):
        with self.assertRaises(CalculatorError) as ctx:
            evaluate("5 % 3")
        message = str(ctx.exception)
        self.assertIn("'%'", message)
        for operator in ("+", "-", "*", "/"):
            self.assertIn(operator, message)

    def test_malformed_input_wrong_token_count(self):
        with self.assertRaises(CalculatorError):
            evaluate("5 +")


class FormatResultTests(unittest.TestCase):
    """format_result renders whole-valued floats without a trailing '.0'."""

    def test_whole_number_has_no_trailing_decimal(self):
        self.assertEqual(format_result(8.0), "8")

    def test_fractional_number_is_rendered_as_is(self):
        self.assertEqual(format_result(2.5), "2.5")


class ReplLifecycleTests(unittest.TestCase):
    """FR1.1, FR1.4, FR1.5, FR3.4: REPL lifecycle via injected I/O."""

    @staticmethod
    def _run(lines):
        remaining = iter(lines)

        def fake_input(_prompt):
            try:
                return next(remaining)
            except StopIteration:
                raise EOFError() from None

        printed = []
        run_repl(input_fn=fake_input, print_fn=printed.append)
        return printed

    def test_welcome_message_shown_first(self):
        printed = self._run(["quit"])
        self.assertIn("Welcome", printed[0])

    def test_blank_input_is_silently_ignored(self):
        printed = self._run(["   ", "quit"])
        self.assertFalse(any(line.startswith("Error:") for line in printed))

    def test_error_is_followed_by_continued_operation(self):
        printed = self._run(["5 % 3", "5 + 3", "quit"])
        self.assertTrue(any(line.startswith("Error:") for line in printed))
        self.assertIn("8", printed)

    def test_quit_ends_the_loop_cleanly(self):
        printed = self._run(["quit"])
        self.assertEqual(printed[-1], "Goodbye.")

    def test_exit_ends_the_loop_cleanly(self):
        printed = self._run(["exit"])
        self.assertEqual(printed[-1], "Goodbye.")

    def test_q_ends_the_loop_cleanly(self):
        printed = self._run(["q"])
        self.assertEqual(printed[-1], "Goodbye.")

    def test_end_of_input_ends_the_loop_without_raising(self):
        # No quit command; input simply runs out (EOFError), as at a closed pipe.
        printed = self._run([])
        self.assertTrue(len(printed) >= 2)


if __name__ == "__main__":
    unittest.main()
