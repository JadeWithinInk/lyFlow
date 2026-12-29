import importlib.util
from pathlib import Path
import unittest


ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location('validate_schema', ROOT / 'scripts/validate_schema.py')
VALIDATE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(VALIDATE)


class LegacyContractUpgradeSchemaTests(unittest.TestCase):
    def test_legacy_upgrade_fields_are_opaque(self):
        validator = VALIDATE.load_validator(ROOT / 'schema/graph-doc.schema.json')
        schema = validator.schema
        self.assertFalse({'contractUpgrade', 'contractUpgradeSource', 'gapUpgradeText', 'gapUpgradeProfile'}
                         & set(schema['$defs']))
        self.assertNotIn('contractUpgradeHistory', schema['properties']['meta']['properties'])

        graph = dict(schemaVersion=1, id='legacy', nodes=[dict(id='n', op='t.src')], edges=[])
        meta = dict(contractUpgradeHistory=[dict(schemaVersion=1, future=True)], owner='keep')
        for fields in (
            dict(contractUpgrade=dict(schemaVersion=1, rules=[dict(kind='gapProfile.v1', unexpected=True)])),
            dict(contractUpgrade=dict(schemaVersion=2, rules=[])),
            dict(contractUpgrade=[]),
            dict(contractUpgrade='legacy'),
            dict(meta=meta),
        ):
            with self.subTest(fields=fields):
                validator.validate(graph | fields)
        self.assertFalse(validator.is_valid(dict(graph, meta=meta, unknownTopLevel=True)))


if __name__ == '__main__':
    unittest.main()
