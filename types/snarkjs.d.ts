/** Minimal typings for the parts of snarkjs 0.7 that zkInfer uses (snarkjs ships no types). */
declare module 'snarkjs' {
  type FileLike = string | { type: 'mem'; data?: Uint8Array };
  interface Groth16Proof {
    pi_a: string[];
    pi_b: string[][];
    pi_c: string[];
    protocol: string;
    curve: string;
  }
  interface Logger {
    info(...a: unknown[]): void;
    debug(...a: unknown[]): void;
    warn(...a: unknown[]): void;
    error(...a: unknown[]): void;
  }
  export const groth16: {
    fullProve(input: unknown, wasm: FileLike, zkey: FileLike, logger?: Logger): Promise<{ proof: Groth16Proof; publicSignals: string[] }>;
    prove(zkey: FileLike, wtns: FileLike, logger?: Logger): Promise<{ proof: Groth16Proof; publicSignals: string[] }>;
    verify(vk: unknown, publicSignals: string[], proof: unknown, logger?: Logger): Promise<boolean>;
  };
  export const wtns: {
    calculate(input: unknown, wasm: FileLike, wtns: FileLike, options?: unknown): Promise<void>;
  };
  export const zKey: {
    newZKey(r1cs: FileLike, ptau: FileLike, zkey: FileLike, logger?: Logger): Promise<unknown>;
    contribute(oldZkey: FileLike, newZkey: FileLike, name: string, entropy: string, logger?: Logger): Promise<Uint8Array>;
    beacon(oldZkey: FileLike, newZkey: FileLike, name: string, beaconHash: string, numIterationsExp: number, logger?: Logger): Promise<Uint8Array>;
    exportVerificationKey(zkey: FileLike, logger?: Logger): Promise<unknown>;
  };
  export const r1cs: {
    info(r1cs: FileLike, logger?: Logger): Promise<{ nConstraints: number; nVars: number; nPrvInputs: number; nPubInputs: number; nOutputs: number }>;
  };
}
