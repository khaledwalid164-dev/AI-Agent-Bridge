import { existsSync, mkdirSync } from 'node:fs';
import os from 'node:os';

export const TEST_TEMP_DIR = process.env.AI_BRIDGE_TEST_TMP
  || (process.platform === 'win32' && existsSync('E:\\AI-Workspace\\tmp')
    ? 'E:\\AI-Workspace\\tmp'
    : os.tmpdir());

mkdirSync(TEST_TEMP_DIR, { recursive: true });
