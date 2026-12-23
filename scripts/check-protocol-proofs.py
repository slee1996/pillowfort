#!/usr/bin/env python3
"""Check each component before its product, without trusting saved fingerprints."""
import argparse
import hashlib
import json
from pathlib import Path
import re
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parent.parent
MODULES = ['M1Delivery', 'M2Admission', 'M3Resume', 'M4Succession', 'RepeatedResume',
           'ResumeAcrossSuccession', 'ReconnectRace', 'Coordination']


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--tlapm', required=True, type=Path)
    parser.add_argument('--output', required=True, type=Path)
    args = parser.parse_args()
    pm = args.tlapm.resolve(strict=True)
    version = subprocess.check_output([pm, '--version'], text=True).strip()
    if version != '342a744':
        raise SystemExit(f'Unexpected TLAPM {version}; expected 342a744')
    out = args.output.resolve()
    out.mkdir(parents=True, exist_ok=True)
    records = []
    with tempfile.TemporaryDirectory(prefix='pillowfort-induction-') as cache:
        for module in MODULES:
            proof = f'verification/{module}Proof.tla'
            result = subprocess.run([pm, '--strict', '--nofp', '--threads', '2', '--cache-dir', cache,
                                     '-I', 'verification', proof], cwd=ROOT, encoding='utf8',
                                    stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
            log = result.stdout.replace(cache, '$PROOF_CACHE').replace(str(ROOT), '$SOURCE')
            (out / f'{module}.log').write_text(log)
            totals = re.findall(r'\[INFO\]: All (\d+) obligations proved\.', log)
            if result.returncode or len(totals) != 1 or not int(totals[0]):
                raise SystemExit(f'{module}: no successful complete proof; see {out / (module + ".log")}')
            records.append({'module': module, 'obligations': int(totals[0]), 'source': {
                f: hashlib.sha256((ROOT / f).read_bytes()).hexdigest() for f in [f'verification/{module}.tla', proof]}})
            print(f'{module}: {totals[0]} obligations proved', flush=True)
    (out / 'induction.json').write_text(json.dumps({
        'proofManager': version, 'strict': True, 'reusedFingerprints': False, 'modules': records,
        'theorem': 'Init /\\ [][Next]_vars => []Safety for the intact modeled transitions, for all natural backlog and operation bounds, positive finite admission-rank and socket bounds, and all trace lengths.',
        'scope': 'Arbitrary finite admission ranks and socket incarnations; M4 models fresh joins, withdrawals and repeated disconnect-driven transfers. The repeated-resume channel retains old completions and receipts. State and per-transfer safety under abstract signatures and storage, not arbitrary JavaScript control flow or unconditional liveness.'
    }, indent=2) + '\n')


if __name__ == '__main__':
    main()
