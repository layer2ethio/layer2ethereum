"""Reads data shreds and block ids of some slots from an Agave ledger, also while the validator runs
(RocksDB secondary instance, nothing is locked or written in the ledger).
Usage: read_shreds.py <ledger dir> <slot> [slot...]   prints one JSON line per slot. Needs rocksdict."""
import base64, json, struct, sys, tempfile
from rocksdict import AccessType, Options, Rdict

path = sys.argv[1] + "/rocksdb"
families = {c: Options(raw_mode=True) for c in Rdict.list_cf(path)}
with tempfile.TemporaryDirectory() as scratch:
    db = Rdict(path, options=Options(raw_mode=True), column_families=families, access_type=AccessType.secondary(scratch))

    def rows(cf, slot):
        it, prefix = db.get_column_family(cf).iter(), struct.pack(">Q", slot)
        it.seek(prefix)
        while it.valid() and it.key()[:8] == prefix:
            yield it.value()
            it.next()

    for slot in map(int, sys.argv[2:]):
        meta = next(iter(rows("double_merkle_meta", slot)), None)
        print(json.dumps({"slot": slot, "blockId": base64.b64encode(meta[:32]).decode() if meta else None, "shreds": [base64.b64encode(v).decode() for v in rows("data_shred", slot)]}))
