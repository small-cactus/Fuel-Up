"""Launch the project Argent client with local ownership metadata before exec."""
import json
import os
from pathlib import Path
import re
import sys

root = Path(__file__).resolve().parents[2]
purpose = 'argent-mcp' if sys.argv[1:2] == ['mcp'] else 'argent-cli'
config = Path.home() / '.config/fuelup/background-jobs.json'
tags = json.loads(config.read_text()) if config.exists() else {}
tag = tags.get(purpose, f'v1:unknown:unknown:fuelup:{purpose}')
if not re.fullmatch(r'v1:[a-z0-9-]+:[a-z0-9-]+:fuelup:' + purpose, tag):
    raise ValueError('Invalid local job tag')
env = {**os.environ, 'AGENT_JOB_TAG': tag}
os.execvpe('node', ['node', str(root / 'node_modules/@swmansion/argent/dist/cli.js'), *sys.argv[1:]], env)
