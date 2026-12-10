/**
 * Upload a two-channel call recording in chunks (as a live call would arrive), then get the
 * redacted result. Redaction runs on the full audio after the call ends.
 *
 *   npm install @autessa/redact
 *   export AUTESSA_API_KEY=...
 *   npx tsx examples/redact-live-call.ts caller.pcm agent.pcm
 */
import { readFile } from 'node:fs/promises';
import { Redact } from '@autessa/redact';

const [callerPath, agentPath] = process.argv.slice(2);
if (!callerPath || !agentPath) throw new Error('Usage: redact-live-call.ts <caller.pcm> <agent.pcm> (16 kHz, 16-bit mono each)');

const redact = new Redact();
const up = await redact.createUploader({ format: 'pcm16', sampleRateHz: 16000, channels: 2, externalId: `demo-${Date.now()}`, language: 'auto' });

// Simulate audio arriving in 20 ms frames (640 bytes at 16 kHz, 16-bit).
const caller = await readFile(callerPath);
const agent = await readFile(agentPath);
for (let off = 0; off < Math.max(caller.length, agent.length); off += 640) {
  if (off < caller.length) up.write(0, caller.subarray(off, off + 640));
  if (off < agent.length) up.write(1, agent.subarray(off, off + 640));
}

const item = await up.finish();
console.log(item.status, `${item.redactions?.length ?? 0} spans redacted`);
for (const r of item.redactions ?? []) console.log(`  ${r.type} ${r.startMs}-${r.endMs} ms (channel ${r.channel})`);
console.log('Redacted audio:', item.redactedAudioUrl);
