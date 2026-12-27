#!/bin/bash
set -euo pipefail

APP_NAME="sale-monitor-next"
SERVER="root@tower"
# Deploy whatever tree this script lives in, so the copy you edited is the
# copy that ships (this repo exists at more than one path locally).
LOCAL_APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REMOTE_APP_DIR="/mnt/user/appdata/$APP_NAME"
REMOTE_BACKUP_DIR="/mnt/user/Backups/${APP_NAME}_backups"
TIMESTAMP=$(date +"%Y%m%d_%H%M%S")

echo "🚀 Deploying $APP_NAME to $SERVER..."

echo "📦 Creating pre-deploy backup on server (code only, no data/)..."
ssh "$SERVER" "mkdir -p '$REMOTE_BACKUP_DIR' && \
  tar -czf '${REMOTE_BACKUP_DIR}/code_${TIMESTAMP}.tar.gz' \
    --exclude='data' \
    --exclude='.git' \
    --exclude='.conda' \
    --exclude='.venv' \
    -C /mnt/user/appdata \
    '$APP_NAME'"

echo "✅ Backup created: ${REMOTE_BACKUP_DIR}/code_${TIMESTAMP}.tar.gz"

echo "🧹 Pruning old code backups (keeping last 5; data_predeploy_* untouched)..."
ssh "$SERVER" "
  cd '$REMOTE_BACKUP_DIR' && \
  ls -1t code_*.tar.gz 2>/dev/null | tail -n +6 | xargs -r rm -f
"
echo "✅ Old backups pruned"

echo "📤 Syncing files with rsync..."
rsync -avz \
  --exclude '.git' \
  --exclude '__pycache__' \
  --exclude '*.pyc' \
  --exclude '.conda' \
  --exclude '.venv' \
  `# .env holds the server's own SMTP/webhook secrets and discovery settings.` \
  `# It is configured on the box, not here; pushing the local one silently` \
  `# replaces live credentials and drops keys this copy never had.` \
  --exclude '.env' \
  `# Local tooling caches — .mypy_cache alone is ~32MB of noise.` \
  --exclude '.mypy_cache' \
  --exclude '.pytest_cache' \
  --exclude '.vscode' \
  --exclude '.claude' \
  --exclude '.github' \
  --exclude '.DS_Store' \
  --exclude 'data/*.json' \
  --exclude 'data/*.db*' \
  --exclude 'data/images/' \
  --exclude 'data/backups/' \
  --exclude 'data/products.csv' \
  --exclude 'data/config.json' \
  "$LOCAL_APP_DIR/" \
  "$SERVER:$REMOTE_APP_DIR/"

echo "✅ Files synced"

echo "🔄 Rebuilding and restarting container..."
ssh "$SERVER" "docker compose -f '$REMOTE_APP_DIR/docker-compose.yml' up --build -d"

echo "✅ Deployment complete!"
echo ""
echo "💡 Tip: Code backup stored as:"
echo "   $REMOTE_BACKUP_DIR/code_${TIMESTAMP}.tar.gz"
echo "💡 DB/files in data/ are NOT touched by deploys or backups."
echo "   To sync database, use: scp data/history.db $SERVER:$REMOTE_APP_DIR/data/"
