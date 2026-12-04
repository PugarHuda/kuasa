/**
 * The issuer's commitment signing (tools/web3id-issuer, concordium_base's SignedCommitments::from_secrets),
 * compiled to WASI so it runs wherever Node runs: on the laptop and in the hosted service alike.
 * Rebuild: cd tools/web3id-issuer && cargo build --release --target wasm32-wasip1 && cp target/wasm32-wasip1/release/web3id-issuer.wasm .
 */
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WASI } from 'node:wasi';

const WASM = new URL('../../tools/web3id-issuer/web3id-issuer.wasm', import.meta.url);
let mod: WebAssembly.Module | undefined;

export type SignInput = { global: unknown; values: Record<string, unknown>; holder: string; issuer: { index: number; subindex: number }; signKey: string };

/** Fresh randomness per attribute, and the issuer's signature over the commitments to `values`. */
export async function signCommitments(input: SignInput): Promise<{ randomness: Record<string, string>; signature: string }> {
  mod ??= await WebAssembly.compile(readFileSync(WASM));
  const dir = mkdtempSync(join(tmpdir(), 'web3id-'));
  const inFile = join(dir, 'in.json');
  const outFile = join(dir, 'out.json');
  writeFileSync(inFile, JSON.stringify(input), { mode: 0o600 }); // holds the issuer key for an instant
  const stdin = openSync(inFile, 'r');
  const stdout = openSync(outFile, 'w');
  try {
    const wasi = new WASI({ version: 'preview1', args: ['web3id-issuer'], env: {}, stdin, stdout, stderr: 2, returnOnExit: true });
    const instance = await WebAssembly.instantiate(mod, wasi.getImportObject() as WebAssembly.Imports);
    const code = wasi.start(instance);
    if (code !== 0) throw new Error(`web3id-issuer exited with ${code}`);
  } finally {
    closeSync(stdin);
    closeSync(stdout);
  }
  try {
    return JSON.parse(readFileSync(outFile, 'utf8'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
