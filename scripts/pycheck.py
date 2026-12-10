"""Compiles every Python file in memory (syntax check) without writing any bytecode.
Usage: python -B scripts/pycheck.py <directory>..."""

import sys
from pathlib import Path

errors = 0
for root in sys.argv[1:]:
	for path in sorted(Path(root).rglob("*.py")):
		try:
			compile(path.read_text(encoding="utf8"), str(path), "exec")
		except SyntaxError as error:
			errors += 1
			print(f"{path}:{error.lineno}: {error.msg}")
sys.exit(1 if errors else 0)
