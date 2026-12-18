#!/usr/bin/env python3
"""Зашифровать файл заказов открытым ключом воркера (/crm/sealkey) для sealed-data.ts.
python3 seal.py pubkey.json orders.json > sealed.txt"""
import base64, json, os, sys
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

def b64u(s): return int.from_bytes(base64.urlsafe_b64decode(s + '=' * (-len(s) % 4)), 'big')
def jwk_b64(n): return base64.urlsafe_b64encode(n.to_bytes(32, 'big')).rstrip(b'=').decode()

pub_jwk = json.load(open(sys.argv[1]))
pub = ec.EllipticCurvePublicNumbers(b64u(pub_jwk['x']), b64u(pub_jwk['y']), ec.SECP256R1()).public_key()
eph = ec.generate_private_key(ec.SECP256R1())
shared = eph.exchange(ec.ECDH(), pub)
key = HKDF(algorithm=hashes.SHA256(), length=32, salt=b'', info=b'aliia-crm-seal').derive(shared)
iv = os.urandom(12)
ct = AESGCM(key).encrypt(iv, open(sys.argv[2], 'rb').read(), None)
n = eph.public_key().public_numbers()
print(json.dumps({'epk': {'kty': 'EC', 'crv': 'P-256', 'x': jwk_b64(n.x), 'y': jwk_b64(n.y)},
                  'iv': base64.b64encode(iv).decode(), 'ct': base64.b64encode(ct).decode()}, separators=(',', ':')))
