// Two recordings of the same name would overwrite each other's boxes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

test('detect-wavs refuses files that would share an output, also across shards', () => {
    const script = fileURLToPath(new URL('../scripts/call-detector/detect-wavs.mjs', import.meta.url));
    const r = spawnSync(process.execPath, ['--import', 'tsx', script, '--out=/nonexistent', '--shard=0/2', 'a/same.wav', 'b/same.WAV'], { encoding: 'utf8' });
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, /a\/same\.wav and b\/same\.WAV would both be written to same\.json/);
});
