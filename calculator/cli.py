"""A command-line calculator REPL supporting +, -, *, and /.

Implements requirements FR1 (REPL lifecycle), FR2 (arithmetic operations),
FR3 (error handling), NFR1 (no unhandled exceptions), and NFR2 (actionable
error messages) from the `requirements` artifact.
"""

from __future__ import annotations

SUPPORTED_OPERATORS = ("+", "-", "*", "/")
QUIT_COMMANDS = ("quit", "exit", "q")


class CalculatorError(Exception):
    """Raised for any bad user input; the message is shown as-is to the user."""


def parse_number(token: str) -> float:
    """Convert an operand token to a float, or raise a friendly CalculatorError."""
    try:
        return float(token)
    except ValueError:
        raise CalculatorError(f"'{token}' is not a number.") from None


def evaluate(line: str) -> float:
    """Evaluate a '<number> <operator> <number>' line and return the result.

    Raises CalculatorError, never any other exception, for any bad input.
    """
    parts = line.split()
    if len(parts) != 3:
        raise CalculatorError(
            "Enter a calculation as '<number> <operator> <number>', e.g. '5 + 3'."
        )
    left_token, operator, right_token = parts
    if operator not in SUPPORTED_OPERATORS:
        raise CalculatorError(
            f"'{operator}' is not a supported operator. "
            f"Use one of: {', '.join(SUPPORTED_OPERATORS)}."
        )
    left = parse_number(left_token)
    right = parse_number(right_token)

    if operator == "+":
        return left + right
    if operator == "-":
        return left - right
    if operator == "*":
        return left * right

    # operator == "/"
    if right == 0:
        raise CalculatorError("Cannot divide by zero.")
    return left / right


def format_result(value: float) -> str:
    """Render a whole-valued float without a trailing '.0'."""
    if isinstance(value, float) and value.is_integer():
        return str(int(value))
    return str(value)


def run_repl(input_fn=input, print_fn=print) -> None:
    """Run the calculator REPL until the user quits or input ends.

    input_fn/print_fn are injectable so tests can drive and observe the loop
    without touching real stdin/stdout.
    """
    print_fn("Welcome to the Python Calculator REPL.")
    print_fn("Enter a calculation like '5 + 3', or 'quit' to exit.")

    while True:
        try:
            line = input_fn("> ")
        except EOFError:
            print_fn("")
            break

        stripped = line.strip()
        if not stripped:
            continue
        if stripped.lower() in QUIT_COMMANDS:
            print_fn("Goodbye.")
            break

        try:
            result = evaluate(stripped)
        except CalculatorError as exc:
            print_fn(f"Error: {exc}")
            continue

        print_fn(format_result(result))


if __name__ == "__main__":
    run_repl()
