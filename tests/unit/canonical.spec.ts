import { CanonicalizationError, canonicalSerialize, evidenceHash } from '../../src/pipeline/canonical';

describe('canonical JSON', () => {
  it('sorts keys at every depth and keeps array order', () => {
    expect(canonicalSerialize({ z: 1, a: { c: [3, 1], b: 2 } })).toBe('{"a":{"b":2,"c":[3,1]},"z":1}');
  });

  it('orders keys by UTF-8 bytes, not locale', () => {
    expect(canonicalSerialize({ alpha: 1, Alpha: 2, ALPHA: 3, é: 4 })).toBe('{"ALPHA":3,"Alpha":2,"alpha":1,"é":4}');
  });

  it('omits undefined properties and normalises -0', () => {
    expect(canonicalSerialize({ a: undefined, b: -0 })).toBe('{"b":0}');
  });

  it.each([NaN, Infinity, -Infinity])('rejects %p instead of coercing it to null', (value) => {
    expect(() => canonicalSerialize({ value })).toThrow(CanonicalizationError);
  });

  it('rejects values JSON cannot represent', () => {
    expect(() => canonicalSerialize([undefined])).toThrow(CanonicalizationError);
    expect(() => canonicalSerialize({ big: BigInt(1) })).toThrow(CanonicalizationError);
  });
});

describe('evidence identity', () => {
  const content = { command: 'npm test', exitCode: 1, output: 'FAIL' };

  it('is stable under key order', () => {
    expect(evidenceHash({ repository: 'r', type: 'terminal_output', content })).toBe(
      evidenceHash({ repository: 'r', type: 'terminal_output', content: { output: 'FAIL', exitCode: 1, command: 'npm test' } }),
    );
  });

  it('separates identical content from different repositories or evidence types', () => {
    const base = evidenceHash({ repository: 'repo-a', type: 'terminal_output', content });
    expect(evidenceHash({ repository: 'repo-b', type: 'terminal_output', content })).not.toBe(base);
    expect(evidenceHash({ repository: 'repo-a', type: 'build_log', content })).not.toBe(base);
  });
});
