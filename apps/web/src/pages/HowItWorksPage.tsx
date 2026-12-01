import { BEHAVIORS, REJECT_REASON_TEXT, type ProviderBehavior } from '@zkinfer/core';
import { ZKINFER_PROGRAM_ADDRESS } from '@zkinfer/client';
import { Addr, Badge, Hash } from '../components/ui';
import { num, ms } from '../lib/format';
import { useStore } from '../lib/store';

function Box({ x, y, w, h, tone, title, lines }: { x: number; y: number; w: number; h: number; tone: string; title: string; lines: string[] }) {
  return (
    <g>
      <rect x={x} y={y} width={w} height={h} rx="14" className={`d-box d-${tone}`} />
      <text x={x + w / 2} y={y + 32} className="d-title" textAnchor="middle">
        {title}
      </text>
      {lines.map((l, i) => (
        <text key={l} x={x + w / 2} y={y + 54 + i * 18} className="d-sub" textAnchor="middle">
          {l}
        </text>
      ))}
    </g>
  );
}

function Diagram() {
  const cells = [
    ['Model registry', 'immutable weight commitments'],
    ['Verifying keys', 'content-addressed (sha256)'],
    ['Escrow', 'one PDA per request'],
    ['Groth16 verifier', 'alt_bn128 · ~104k CU'],
  ];
  return (
    <div className="diagram-wrap">
      <svg viewBox="0 0 960 400" role="img" aria-labelledby="arch-title arch-desc">
        <title id="arch-title">zkInfer architecture</title>
        <desc id="arch-desc">
          The customer escrows payment and commits to its input on Solana, sends the input to the provider gateway, which
          runs the model, gets a Groth16 proof from the prover cluster and submits it to the zkInfer program for verification
          and settlement. The customer verifies the proof independently using keys read from Solana.
        </desc>
        <defs>
          <marker id="arr" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path d="M0 0 10 5 0 10z" className="d-arrowhead" />
          </marker>
        </defs>

        <Box x={40} y={40} w={220} h={100} tone="user" title="Customer app" lines={['commits input · pays escrow', 'verifies every proof itself']} />
        <Box x={370} y={40} w={220} h={100} tone="provider" title="Provider gateway" lines={['escrow check · inference', 'proof orchestration · settlement']} />
        <Box x={700} y={40} w={220} h={100} tone="provider" title="Prover cluster" lines={['stateless Groth16 nodes', 'scale out (CPU / GPU)']} />

        <rect x="40" y="262" width="880" height="118" rx="14" className="d-box d-chain" />
        <text x="58" y="288" className="d-title">zkInfer program on Solana</text>
        <text x="902" y="288" className="d-label" textAnchor="end">⑤ verify, then pay the provider or refund + slash</text>
        {cells.map(([t, sub], i) => (
          <g key={t}>
            <rect x={58 + i * 216} y={302} width={196} height={60} rx="10" className="d-cell" />
            <text x={58 + i * 216 + 98} y={327} className="d-cell-title" textAnchor="middle">
              {t}
            </text>
            <text x={58 + i * 216 + 98} y={346} className="d-sub" textAnchor="middle">
              {sub}
            </text>
          </g>
        ))}

        {/* customer <-> gateway */}
        <path d="M260 74 H 366" className="d-line" markerEnd="url(#arr)" />
        <text x="315" y="64" className="d-label" textAnchor="middle">② input + nonce</text>
        <path d="M370 108 H 264" className="d-line d-dashed" markerEnd="url(#arr)" />
        <text x="315" y="128" className="d-label" textAnchor="middle">⑥ output + proof</text>

        {/* gateway <-> provers */}
        <path d="M590 74 H 696" className="d-line" markerEnd="url(#arr)" />
        <text x="645" y="64" className="d-label" textAnchor="middle">③ witness</text>
        <path d="M700 108 H 594" className="d-line" markerEnd="url(#arr)" />
        <text x="645" y="128" className="d-label" textAnchor="middle">Groth16 proof</text>

        {/* customer <-> chain */}
        <path d="M120 140 V 258" className="d-line" markerEnd="url(#arr)" />
        <text x="112" y="196" className="d-label" textAnchor="end">① commit input</text>
        <text x="112" y="213" className="d-label" textAnchor="end">+ escrow</text>
        <path d="M200 262 V 144" className="d-line d-dashed" markerEnd="url(#arr)" />
        <text x="210" y="196" className="d-label">⑦ read registry, verifying</text>
        <text x="210" y="213" className="d-label">key and verdict (no trust)</text>

        {/* gateway -> chain */}
        <path d="M480 140 V 258" className="d-line" markerEnd="url(#arr)" />
        <text x="490" y="204" className="d-label">④ submit proof</text>
      </svg>
    </div>
  );
}

const ORDER: ProviderBehavior[] = ['substitute', 'forge', 'tamper', 'replay'];

export function HowItWorksPage() {
  const s = useStore();
  const c = s.circuitInfo;
  const verifyRuns = s.history.filter((r) => r.job?.computeUnits && r.job.verdict?.status === 'Verified');
  const cu = verifyRuns[0]?.job?.computeUnits;

  return (
    <div className="prose" style={{ display: 'flex', flexDirection: 'column', gap: 16, maxWidth: 1100 }}>
      <div className="panel">
        <div className="panel-body">
          <h3>Don’t trust the provider. Verify the model.</h3>
          <p>
            When you pay for a specific model through an API, you normally have to trust the provider’s word that it ran that
            model. zkInfer replaces that trust with math: the provider commits to its model’s weights on Solana once, and every
            response carries a zero-knowledge proof that <em>the committed model</em> produced <em>this output</em> on{' '}
            <em>your input</em>. The Solana program verifies the proof before releasing payment; your app verifies it again
            locally. The weights and your input stay private.
          </p>
        </div>
      </div>

      <Diagram />

      <div className="facts">
        <div className="fact">
          <div className="fact-value">{c ? num(c.constraints) : '—'}</div>
          <div className="fact-label">R1CS constraints (64→32→10 MLP + Poseidon commitments)</div>
        </div>
        <div className="fact">
          <div className="fact-value">256 B</div>
          <div className="fact-label">Groth16 proof size, constant for any model size</div>
        </div>
        <div className="fact">
          <div className="fact-value">{cu ? num(cu) : '~104,000'}</div>
          <div className="fact-label">Compute units to verify on-chain (of 1.4M per tx)</div>
        </div>
        <div className="fact">
          <div className="fact-value">{c?.benchmark ? ms(c.benchmark.proveMs) : '~1.1 s'}</div>
          <div className="fact-label">Proving time per inference (CPU, snarkjs)</div>
        </div>
        <div className="fact">
          <div className="fact-value">2^{c?.ptau.power ?? 15}</div>
          <div className="fact-label">Hermez Powers-of-Tau ceremony (54 contributions)</div>
        </div>
      </div>

      <div className="panel">
        <div className="panel-body">
          <h3>What the proof binds together</h3>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Public signal</th>
                  <th>Computed as</th>
                  <th>Checked against</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td>model commitment</td>
                  <td className="mono">Poseidon(1, pack8(W) ‖ biases ‖ salt)</td>
                  <td>the model’s immutable on-chain registry entry</td>
                </tr>
                <tr>
                  <td>input commitment</td>
                  <td className="mono">Poseidon(2, features ‖ nonce)</td>
                  <td>the commitment the user escrowed with the payment</td>
                </tr>
                <tr>
                  <td>output commitment</td>
                  <td className="mono">Poseidon(3, logits ‖ label)</td>
                  <td>the answer the provider returned (checked by the client)</td>
                </tr>
                <tr>
                  <td>predicted label</td>
                  <td className="mono">first argmax(logits)</td>
                  <td>recorded on-chain as the verified result</td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      </div>

      <div className="panel">
        <div className="panel-body">
          <h3>Attacks the demo can launch, and why each one fails</h3>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Attack</th>
                  <th>What the provider does</th>
                  <th>Why it fails</th>
                  <th>On-chain result</th>
                </tr>
              </thead>
              <tbody>
                {ORDER.map((b) => (
                  <tr key={b}>
                    <td className="strong">{BEHAVIORS[b].title}</td>
                    <td style={{ whiteSpace: 'normal', minWidth: 240 }}>{BEHAVIORS[b].attack}</td>
                    <td style={{ whiteSpace: 'normal', minWidth: 240 }}>{BEHAVIORS[b].caughtBy}</td>
                    <td>
                      <Badge tone="bad">{BEHAVIORS[b].expectedReason}</Badge>
                      <div className="tiny muted" style={{ whiteSpace: 'normal' }}>
                        {REJECT_REASON_TEXT[BEHAVIORS[b].expectedReason!]}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="small muted" style={{ marginTop: 10 }}>
            A rejected proof refunds the user and slashes 2× the price from the provider’s bond. A provider that simply never
            answers is refunded after the timeout (<span className="mono">public_refund_expired</span>). Cheating never pays.
          </p>
        </div>
      </div>

      <div className="panel">
        <div className="panel-body">
          <h3>Deployment facts</h3>
          <dl className="kv">
            <dt>Program</dt>
            <dd>
              <Addr value={ZKINFER_PROGRAM_ADDRESS} />
            </dd>
            <dt>Circuit</dt>
            <dd>
              {c?.name ?? '—'} · {c?.architecture ?? ''}
            </dd>
            <dt>Verifying key</dt>
            <dd>
              sha256 <Hash value={c?.vkHash} /> (stored on-chain, content-addressed)
            </dd>
            <dt>Trusted setup</dt>
            <dd>
              Phase 1: {c?.ptau.file ?? '—'} · Phase 2: fresh contribution + random beacon (see circuits/build.ts)
            </dd>
          </dl>
          <p className="small muted" style={{ marginTop: 10 }}>
            Full design, threat model, scalability analysis and research survey: <span className="mono">ARCHITECTURE.md</span>.
          </p>
        </div>
      </div>
    </div>
  );
}
