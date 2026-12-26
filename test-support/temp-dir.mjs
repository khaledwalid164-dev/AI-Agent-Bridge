import { existsSync, mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const TEST_TEMP_DIR = process.env.BRIDGE_TEST_TMPDIR
  || process.env.AI_BRIDGE_TEST_TMP
  || (process.platform === 'win32' && existsSync('E:\\AI-Workspace')
    ? 'E:\\AI-Workspace\\tmp'
    : path.join(os.tmpdir(), 'ai-agent-bridge-test'));

mkdirSync(TEST_TEMP_DIR, { recursive: true });
