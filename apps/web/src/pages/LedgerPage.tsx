import { Fragment, useEffect, useRef, useState } from 'react';
import { ZKINFER_PROGRAM_ADDRESS, fetchTransaction, listRequests, type RequestView, type TransactionDetails } from '@zkinfer/client';
import { REJECT_REASON_TEXT } from '@zkinfer/core';
import { IconChain, IconLayers, IconServer } from '../components/icons';
import { Addr, Badge, Hash, Panel, TxLink } from '../components/ui';
import { rpc } from '../lib/chain';
import { num, sol, timeAgo } from '../lib/format';
import { useStore } from '../lib/store';

interface TxRow extends TransactionDetails {
  instruction: string;
  summary: string | null;
}

function parseTx(t: TransactionDetails): TxRow {
  const ix = t.logs.find((l) => l.includes('Instruction: '));
  const summary = t.logs.find((l) => l.includes('zkInfer: '));
  return {
    ...t,
    instruction: ix ? ix.slice(ix.indexOf('Instruction: ') + 13) : 'unknown',
    summary: summary ? summary.slice(summary.indexOf('zkInfer: ') + 9) : null,
  };
}

const IX_TONE: Record<string, 'ok' | 'user' | 'provider' | 'chain' | undefined> = {
  ProviderSubmitProof: 'chain',
  UserCreateRequest: 'user',
  ModelRegister: 'provider',
  ProviderRegister: 'provider',
  CircuitRegister: 'provider',
};

export function LedgerPage() {
  const s = useStore();
  const [txs, setTxs] = useState<TxRow[]>([]);
  const [requests, setRequests] = useState<RequestView[]>([]);
  const [open, setOpen] = useState<string | null>(null);
  const cache = useRef(new Map<string, TxRow>());

  useEffect(() => {
    let stop = false;
    const load = async () => {
      try {
        const sigs = await rpc.getSignaturesForAddress(ZKINFER_PROGRAM_ADDRESS, { limit: 40, commitment: 'confirmed' }).send();
        const rows: TxRow[] = [];
        for (const sig of sigs) {
          let row = cache.current.get(sig.signature);
          if (!row) {
            const t = await fetchTransaction(rpc, sig.signature);
            if (!t) continue;
            row = parseTx(t);
            cache.current.set(sig.signature, row);
          }
          rows.push(row);
        }
        const reqs = await listRequests(rpc);
        if (!stop) {
          setTxs(rows);
          setRequests(reqs.slice(0, 40));
        }
      } catch {
        /* RPC down: keep the last snapshot */
      }
      if (!stop) setTimeout(load, 3000);
    };
    void load();
    return () => {
      stop = true;
    };
  }, []);

  const modelName = (addr: string) => s.models.find((m) => m.address === addr)?.name ?? addr.slice(0, 6);

  return (
    <>
      <div className="two-col">
        <Panel persona="provider" icon={<IconServer size={18} />} eyebrow="Registry · on-chain" title="Provider & circuit">
          {s.provider ? (
            <dl className="kv">
              <dt>Provider</dt>
              <dd>
                {s.provider.name} · <Addr value={s.provider.address} />
              </dd>
              <dt>Authority</dt>
              <dd>
                <Addr value={s.provider.authority} />
              </dd>
              <dt>Bond</dt>
              <dd>{sol(s.provider.bondLamports)} SOL</dd>
              <dt>Verified / rejected</dt>
              <dd>
                {num(s.provider.verifiedCount)} / {num(s.provider.rejectedCount)}
              </dd>
              <dt>Earned / slashed</dt>
              <dd>
                {sol(s.provider.totalEarnedLamports)} / {sol(s.provider.totalSlashedLamports)} SOL
              </dd>
            </dl>
          ) : (
            <div className="empty">Provider not registered yet</div>
          )}
          {s.circuit && (
            <dl className="kv">
              <dt>Circuit</dt>
              <dd>
                {s.circuit.name} · <Addr value={s.circuit.address} />
              </dd>
              <dt>VK sha256</dt>
              <dd>
                <Hash value={s.circuit.vkHash} />
              </dd>
              <dt>Public inputs</dt>
              <dd>{s.circuit.numPublicInputs} (model, input, output commitments + label)</dd>
            </dl>
          )}
        </Panel>

        <Panel persona="chain" icon={<IconLayers size={18} />} eyebrow="Registry · on-chain" title="Registered models">
          {s.models.length ? (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Model</th>
                    <th>Commitment</th>
                    <th>Price</th>
                    <th>Status</th>
                    <th>Account</th>
                  </tr>
                </thead>
                <tbody>
                  {s.models.map((m) => (
                    <tr key={m.address}>
                      <td>
                        {m.name} <span className="muted">v{m.version}</span>
                      </td>
                      <td>
                        <Hash value={m.commitment} />
                      </td>
                      <td>{sol(m.priceLamports)} SOL</td>
                      <td>{m.active ? <Badge tone="ok">active</Badge> : <Badge>paused</Badge>}</td>
                      <td>
                        <Addr value={m.address} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="empty">No models registered</div>
          )}
        </Panel>
      </div>

      <Panel
        persona="chain"
        icon={<IconChain size={18} />}
        eyebrow="Solana · program transactions"
        title="zkInfer program activity"
        sub={
          <>
            Program <Addr value={ZKINFER_PROGRAM_ADDRESS} /> · click a row for its logs
          </>
        }
      >
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>When</th>
                <th>Instruction</th>
                <th>Outcome</th>
                <th className="right">Compute units</th>
                <th>Slot</th>
                <th>Signature</th>
              </tr>
            </thead>
            <tbody>
              {txs.map((t) => (
                <Fragment key={t.signature}>
                  <tr className="clickable" onClick={() => setOpen(open === t.signature ? null : t.signature)}>
                    <td className="muted">{t.blockTime ? timeAgo(Number(t.blockTime) * 1000) : '—'}</td>
                    <td>
                      <Badge tone={IX_TONE[t.instruction]}>{t.instruction}</Badge>
                    </td>
                    <td className="ellipsis" style={{ maxWidth: 420 }}>
                      {!t.ok ? (
                        <Badge tone="bad">failed</Badge>
                      ) : t.summary?.includes('VERIFIED') ? (
                        <Badge tone="ok">{t.summary}</Badge>
                      ) : t.summary?.includes('REJECTED') ? (
                        <Badge tone="bad">{t.summary}</Badge>
                      ) : (
                        <span className="muted">{t.summary ?? '—'}</span>
                      )}
                    </td>
                    <td className="right">{num(t.computeUnits)}</td>
                    <td className="muted">{t.slot.toString()}</td>
                    <td>
                      <TxLink signature={t.signature} />
                    </td>
                  </tr>
                  {open === t.signature && (
                    <tr>
                      <td colSpan={6}>
                        <div className="logs-box">{t.logs.join('\n')}</div>
                      </td>
                    </tr>
                  )}
                </Fragment>
              ))}
              {!txs.length && (
                <tr>
                  <td colSpan={6} className="muted">
                    No transactions yet
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </Panel>

      <Panel persona="user" icon={<IconChain size={18} />} eyebrow="Solana · escrow accounts" title="Inference requests">
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Request</th>
                <th>User</th>
                <th>Model paid for</th>
                <th>Status</th>
                <th>Proven label</th>
                <th>Escrow</th>
                <th>Slashed</th>
                <th>Input commitment</th>
              </tr>
            </thead>
            <tbody>
              {requests.map((r) => (
                <tr key={r.address}>
                  <td>
                    <Addr value={r.address} />
                  </td>
                  <td>
                    <Addr value={r.user} />
                  </td>
                  <td>{modelName(r.model)}</td>
                  <td title={REJECT_REASON_TEXT[r.rejectReason]}>
                    {r.status === 'Verified' ? (
                      <Badge tone="ok">Verified</Badge>
                    ) : r.status === 'Rejected' ? (
                      <Badge tone="bad">{r.rejectReason}</Badge>
                    ) : (
                      <Badge>{r.status}</Badge>
                    )}
                  </td>
                  <td>{r.outputLabel ?? '—'}</td>
                  <td>{sol(r.amountLamports)} SOL</td>
                  <td>{r.slashedLamports > 0n ? `${sol(r.slashedLamports)} SOL` : '—'}</td>
                  <td>
                    <Hash value={r.inputCommitment} />
                  </td>
                </tr>
              ))}
              {!requests.length && (
                <tr>
                  <td colSpan={8} className="muted">
                    No requests yet
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </Panel>
    </>
  );
}
