#!/usr/bin/env python3
"""Exercise the actual candidate rollback configuration-restoration block."""
import os
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
from unittest.mock import patch

source = Path('scripts/deploy-openclaw.sh').read_text()
start = source.index("compose_source, compose_destination, env_source, env_destination, config_source, config_destination = map(Path, sys.argv[1:])")
end = source.index("\nPY\n    restore_status=$?", start)
block = 'import os, sys, tempfile\nfrom pathlib import Path\n' + source[start:end]
with TemporaryDirectory() as tmp:
    root = Path(tmp)
    pairs = []
    for name in ('compose', 'env', 'config'):
        old, live = root / (name + '.before'), root / (name + '.live')
        old.write_text('old-' + name); live.write_text('new-' + name)
        old.chmod(0o600 if name != 'compose' else 0o644)
        pairs.extend((str(old), str(live)))
    with patch.object(sys, 'argv', ['rollback', *pairs]), patch.object(os, 'chown') as chown:
        exec(compile(block, 'actual-deployment-rollback', 'exec'), {})
    for name in ('compose', 'env', 'config'):
        assert (root / (name + '.live')).read_text() == 'old-' + name
    assert (root / 'config.live').stat().st_mode & 0o777 == 0o600
    assert chown.call_count == 1 and chown.call_args.args[1:] == (1000, 1000)
print('OKABE_CANDIDATE_CONFIG_ROLLBACK=passed')
