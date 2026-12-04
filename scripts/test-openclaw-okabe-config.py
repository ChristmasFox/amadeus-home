#!/usr/bin/env python3
import copy
import importlib.util
from pathlib import Path

path = Path(__file__).with_name('openclaw_prepare.py')
spec = importlib.util.spec_from_file_location('okabe', path)
okabe = importlib.util.module_from_spec(spec)
spec.loader.exec_module(okabe)
base = {'agents': {'defaults': {'workspace': '/home/node/.openclaw/workspace'}},
        'channels': {'whatsapp': {'defaultAccount': 'secondary', 'groups': {'*': {'requireMention': False}},
                                  'accounts': {'secondary': {'enabled': True}}}}}
before = copy.deepcopy(base)
result = okabe.configure_okabe(base)
assert base == before
assert result['channels']['whatsapp']['groups'] == base['channels']['whatsapp']['groups']
assert result['channels']['whatsapp']['accounts']['secondary'] == {'enabled': True}
assert result['channels']['whatsapp']['accounts']['okabe']['groups']['*']['requireMention'] is True
assert result['agents']['entries']['okabe']['workspace'] != base['agents']['defaults']['workspace']
assert result['tools']['sessions']['visibility'] == 'agent'
assert result['tools']['agentToAgent']['enabled'] is False
assert okabe.configure_okabe({'tools': {'sessions': {'visibility': 'self'}}})['tools']['sessions']['visibility'] == 'self'
assert okabe.configure_okabe(result) == result
group_policy = copy.deepcopy(result['channels']['whatsapp']['accounts']['okabe']['groups'])
okabe.ensure_group_image_policies(result['channels']['whatsapp'])
assert result['channels']['whatsapp']['accounts']['okabe']['groups'] == group_policy
for conflict in [
    {'bindings': [{'agentId': 'main', 'match': {'channel': 'whatsapp', 'accountId': '*', 'peer': {'kind': 'group', 'id': 'example'}}}]},
    {'agents': {'entries': {'okabe': {'workspace': '/unsafe'}}}},
]:
    try:
        okabe.configure_okabe(conflict)
    except ValueError:
        pass
    else:
        raise AssertionError('conflict accepted')
print('OKABE_CONFIGURATION_TEST=passed')

from tempfile import TemporaryDirectory
with TemporaryDirectory() as tmp:
    data = Path(tmp)
    (data / 'config').mkdir()
    marker = data / 'config' / 'enable-okabe'
    assert not okabe.okabe_requested(data, {})
    marker.write_text('enable-okabe-v1\n')
    assert okabe.okabe_requested(data, {})
    marker.write_text('unexpected')
    try:
        okabe.okabe_requested(data, {})
    except ValueError:
        pass
    else:
        raise AssertionError('invalid marker accepted')
    marker.unlink()
    marker.symlink_to(data / 'missing')
    try:
        okabe.okabe_requested(data, {})
    except ValueError:
        pass
    else:
        raise AssertionError('symlink marker accepted')
print('OKABE_OPT_IN_TEST=passed')
