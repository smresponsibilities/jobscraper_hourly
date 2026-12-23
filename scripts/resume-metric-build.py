"""Single entrypoint wrapper delegating to state/autoapply/resumes/metric-edition/build.py."""
from pathlib import Path
import runpy

CANONICAL_BUILD = Path(__file__).resolve().parents[1] / "state/autoapply/resumes/metric-edition/build.py"

if __name__ == "__main__":
    runpy.run_path(str(CANONICAL_BUILD), run_name="__main__")
