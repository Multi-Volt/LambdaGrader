"""Runs tests/unit.js inside the app page in headless Chromium.

    python tests/run_unit.py
"""
import os, sys
from harness import HERE, app


def main():
    with app() as s:
        res = s.page.evaluate(open(os.path.join(HERE, 'unit.js')).read())
        print(f"{res['count'] - len(res['fails'])}/{res['count']} unit checks passed")
        for f in res['fails']:
            print('  FAIL', f)
        problems = res['fails'] + s.errors + s.foreign_requests() + s.csp_violations()
    if problems:
        print('FAILED:', problems)
        sys.exit(1)
    print('ALL PASSED')


if __name__ == '__main__':
    main()
