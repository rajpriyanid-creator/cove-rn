set -euo pipefail
cd /mnt/d/Software_Development/autocode-rn
git status -s
git add -A
git status -s
git commit -m "feat(phase-1): ECDSA PoP auth, E2EE call signaling, durable storage adapters, Vault encryption, outbox & relay hardening"
git push -u origin phase-1-security-durability