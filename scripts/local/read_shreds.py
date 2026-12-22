"""Development helper: dumps the data shreds of one slot from a local ledger's RocksDB as JSON.
Needs `pip install rocksdict`. Usage: read_shreds.py <ledger dir> <slot>"""
import json, struct, sys
from rocksdict import AccessType, Options, Rdict

path, slot = sys.argv[1] + "/rocksdb", int(sys.argv[2])
families = {c: Options(raw_mode=True) for c in Rdict.list_cf(path)}
db = Rdict(path, options=Options(raw_mode=True), column_families=families, access_type=AccessType.read_only())

def rows(cf):
    it = db.get_column_family(cf).iter()
    prefix = struct.pack(">Q", slot)
    it.seek(prefix)
    while it.valid() and it.key()[:8] == prefix:
        yield it.value()
        it.next()

meta = next(iter(rows("double_merkle_meta")), None)
print(json.dumps({"slot": slot, "blockId": meta[:32].hex() if meta else None, "shreds": [v.hex() for v in rows("data_shred")]}))
