/**
 * Import this first in a test file that builds a gateway or calls a writer without naming a file:
 * the whole process then uses its own data folder, so no row reaches the owner's usage log.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const ownData = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-own-data-'));
process.env.KEYSMITH_DATA = ownData;
process.on('exit', () => fs.rmSync(ownData, { recursive: true, force: true }));
