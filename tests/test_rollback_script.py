"""rollback-sale-monitor.sh, run against a fake ssh that logs its commands."""
import os
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
BACKUP = "/mnt/user/Backups/sale-monitor-next_backups/code_1.tar.gz"


def _run(tmp_path, backup_exists):
    log = tmp_path / "log"
    ssh = tmp_path / "ssh"
    ssh.write_text(
        '#!/bin/bash\necho "$2" >> "$SSH_LOG"\n'
        f'case "$2" in "test -f"*) exit {0 if backup_exists else 1};; esac\n'
    )
    ssh.chmod(0o755)
    env = {**os.environ, "PATH": f"{tmp_path}:{os.environ['PATH']}", "SSH_LOG": str(log)}
    proc = subprocess.run(["bash", str(ROOT / "rollback-sale-monitor.sh"), "code_1.tar.gz"],
                          env=env, capture_output=True, text=True, timeout=30)
    return proc.returncode, log.read_text()


def test_restores_from_where_deploy_writes_backups(tmp_path):
    code, log = _run(tmp_path, backup_exists=True)
    assert code == 0
    assert f"tar -xzf '{BACKUP}'" in log
    assert log.index("down") < log.index("tar -xzf") < log.index("up --build -d")
    deploy = (ROOT / "deploy.sh").read_text()
    assert 'REMOTE_BACKUP_DIR="/mnt/user/Backups/${APP_NAME}_backups"' in deploy


def test_missing_backup_leaves_app_running(tmp_path):
    code, log = _run(tmp_path, backup_exists=False)
    assert code != 0
    assert "docker compose" not in log
