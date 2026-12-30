#!/usr/bin/env python3
"""Run the deploy's actual configuration validator on a synthetic Okabe config."""
import importlib.util
import json
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory

prepare_path = Path('scripts/openclaw_prepare.py')
spec = importlib.util.spec_from_file_location('prepare', prepare_path)
prepare = importlib.util.module_from_spec(spec)
spec.loader.exec_module(prepare)
config = json.loads(Path('integrations/openclaw/openclaw.json.example').read_text())
config.setdefault('commands', {})['ownerAllowFrom'] = ['whatsapp:+15550100000']
config['tools']['toolsBySender'] = {'*': {'allow': [*prepare.NON_OWNER_TOOL_ALLOWLIST, *prepare.LUCKIN_TOOL_ALLOWLIST, "amadeus_animation", "amadeus_sticker", "amadeus_cloud_pc"]}, 'e164:+15550100000': {'allow': ['*']}}
config['channels']['whatsapp']['allowFrom'] = ['+15550100000', '*']
config['channels']['whatsapp']['accounts']['secondary'].update({'dmPolicy': 'open', 'allowFrom': ['+15550100000', '*']})
config = prepare.configure_okabe(config)
accounts = config['channels']['whatsapp']['accounts']
accounts['mayuri'] = json.loads(json.dumps(accounts['okabe']))
for name in ('okabe', 'mayuri'):
    tools = prepare.COMPANION_PRE_UPSCALE if name == 'mayuri' else prepare.LEGACY_COMPANION_TOOLS
    accounts[name]['groups'] = {'*': {'requireMention': True, 'tools': {'allow': list(tools)}}}
for _ in range(2):
    prepare.ensure_companion_animation(config['channels']['whatsapp'])
    for name in ('okabe', 'mayuri'):
        assert accounts[name]['groups']['*']['tools']['allow'] == [*prepare.LEGACY_COMPANION_TOOLS, 'amadeus_animation', 'amadeus_sticker', 'amadeus_status_photo', 'amadeus_delegate', 'amadeus_image_upscale']
source = Path('scripts/deploy-openclaw.sh').read_text()
anchor = 'orb -m "$MACHINE" -u root python3 - "$OPENCLAW_DATA_DIR/config/openclaw.json" "$ROOT_DIR/integrations/openclaw/openclaw.json.example" <<\'PY\'\n'
assert source.count(anchor) == 1
validator = source.rsplit(anchor, 1)[1].split('\nPY\n', 1)[0]
with TemporaryDirectory() as tmp:
    path = Path(tmp) / 'openclaw.json'
    path.write_text(json.dumps(config))
    result = subprocess.run([sys.executable, '-', str(path), 'integrations/openclaw/openclaw.json.example'], input=validator, text=True, capture_output=True)
    if result.returncode:
        raise AssertionError(result.stderr)
    assert 'OWNER_TOOL_POLICY=group_scoped' in result.stdout
    config['channels']['whatsapp']['accounts']['okabe']['groups']['*']['requireMention'] = False
    path.write_text(json.dumps(config))
    result = subprocess.run([sys.executable, '-', str(path), 'integrations/openclaw/openclaw.json.example'], input=validator, text=True, capture_output=True)
    assert result.returncode != 0 and 'okabe group policy' in result.stderr.lower()
print('OKABE_DEPLOY_CONFIG_VALIDATOR=passed')
