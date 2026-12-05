import { mkdirSync } from 'node:fs';
import os from 'node:os';

export const TEST_TEMP_DIR = process.platform === 'win32'
  ? 'E:\\AI-Workspace\\tmp'
  : os.tmpdir();

mkdirSync(TEST_TEMP_DIR, { recursive: true });
