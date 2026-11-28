/**
 * Test: Canonical Serialization Conformance
 * 
 * Run against canonical protocol test vectors to verify implementation.
 */

import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

// Runs the production serializer, not a copy, against the RFC-0001 vectors.
import { canonicalSerialize } from '../../src/pipeline/canonical';

interface TestVector {
  id: string;
  title: string;
  input: any;
  expected: {
    utf8: string;
    hex: string;
    length: number;
  };
}

function runTest(vector: TestVector): { pass: boolean; message: string } {
  try {
    const canonical = canonicalSerialize(vector.input);
    const expected = vector.expected.utf8;
    
    if (canonical === expected) {
      return { pass: true, message: `✅ ${vector.id}: PASS` };
    } else {
      return {
        pass: false,
        message: `❌ ${vector.id}: FAIL\n  Expected: ${expected}\n  Got:      ${canonical}`
      };
    }
  } catch (error: any) {
    return { pass: false, message: `❌ ${vector.id}: ERROR - ${error.message}` };
  }
}

// Load and run tests
// Point CANONICAL_VECTORS_DIR at canonical-protocol/test-vectors/serialization
const vectorsPath = process.env.CANONICAL_VECTORS_DIR ?? path.resolve(__dirname, '../../../canonical-protocol/test-vectors/serialization');

const files = fs.readdirSync(vectorsPath)
  .filter(f => f.endsWith('.json') && f.startsWith('SER-'));

console.log(`Found ${files.length} test vectors\n`);

let passed = 0;
let failed = 0;

for (const file of files) {
  const vector: TestVector = JSON.parse(
    fs.readFileSync(path.join(vectorsPath, file), 'utf-8')
  );
  
  const result = runTest(vector);
  console.log(result.message);
  
  if (result.pass) passed++;
  else failed++;
}

console.log(`\n${passed}/${passed + failed} tests passed`);
if (failed > 0) process.exitCode = 1;

export {};
