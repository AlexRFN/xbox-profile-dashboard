"""JSON text in the compact form the database and the SSE streams use.

Standard library only: every orjson release up to 3.13.0 has open advisories
(PYSEC-2026-4403 to 4406), two of them memory corruption in dumps().
"""

import json


def dumps(obj) -> str:
    """Compact, UTF-8 kept as is: stored values are compared as text."""
    return json.dumps(obj, separators=(",", ":"), ensure_ascii=False)
