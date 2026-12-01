import { useEffect, useRef, useState } from 'react';
import { featuresFromIntensity } from '@zkinfer/core';
import type { Sample } from '../lib/api';
import { IconEraser } from './icons';

const SIZE = 400; // internal canvas resolution (rendered at 200 css px)

interface Props {
  features: number[] | null;
  samples: Sample[];
  onChange(features: number[] | null, meta: { source: 'draw' | 'sample' | 'clear'; label?: number }): void;
  disabled?: boolean;
}

/** Draw a digit (or pick a test-set sample); shows exactly the 8x8 features the model will see. */
export function DigitPad({ features, samples, onChange, disabled }: Props) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const drawing = useRef(false);
  const last = useRef<{ x: number; y: number } | null>(null);
  const cycle = useRef<Record<number, number>>({});
  const drawn = useRef<number[] | null>(null); // the features last produced by the canvas itself
  const [hasInk, setHasInk] = useState(false);

  const ctx = () => canvas.current!.getContext('2d', { willReadFrequently: true })!;

  const clear = () => {
    ctx().clearRect(0, 0, SIZE, SIZE);
    setHasInk(false);
    onChange(null, { source: 'clear' });
  };

  // Features chosen outside the canvas (test samples, scenario defaults) are rendered as 8x8 blocks.
  useEffect(() => {
    if (features && features === drawn.current) return;
    const c = ctx();
    c.clearRect(0, 0, SIZE, SIZE);
    setHasInk(false);
    if (!features) return;
    const cell = SIZE / 8;
    features.forEach((v, k) => {
      if (!v) return;
      c.fillStyle = `rgba(255,255,255,${v / 16})`;
      c.fillRect((k % 8) * cell, Math.floor(k / 8) * cell, cell, cell);
    });
  }, [features]);

  useEffect(() => {
    const c = ctx();
    c.lineCap = 'round';
    c.lineJoin = 'round';
    c.strokeStyle = '#ffffff';
    c.lineWidth = 30;
  }, []);

  const point = (e: React.PointerEvent) => {
    const r = canvas.current!.getBoundingClientRect();
    return { x: ((e.clientX - r.left) / r.width) * SIZE, y: ((e.clientY - r.top) / r.height) * SIZE };
  };

  const recompute = () => {
    const data = ctx().getImageData(0, 0, SIZE, SIZE).data;
    const alpha = new Uint8Array(SIZE * SIZE);
    for (let i = 0; i < alpha.length; i++) alpha[i] = data[i * 4 + 3];
    const res = featuresFromIntensity(alpha, SIZE, SIZE);
    drawn.current = res ? res.features : null;
    if (res) onChange(res.features, { source: 'draw' });
  };

  const down = (e: React.PointerEvent) => {
    if (disabled) return;
    if (!drawing.current && !hasInk) ctx().clearRect(0, 0, SIZE, SIZE); // replace a rendered sample
    canvas.current!.setPointerCapture(e.pointerId);
    drawing.current = true;
    last.current = point(e);
    const p = last.current;
    const c = ctx();
    c.beginPath();
    c.arc(p.x, p.y, c.lineWidth / 2, 0, Math.PI * 2);
    c.fillStyle = '#ffffff';
    c.fill();
    setHasInk(true);
  };
  const move = (e: React.PointerEvent) => {
    if (!drawing.current || !last.current) return;
    const p = point(e);
    const c = ctx();
    c.beginPath();
    c.moveTo(last.current.x, last.current.y);
    c.lineTo(p.x, p.y);
    c.stroke();
    last.current = p;
  };
  const up = () => {
    if (!drawing.current) return;
    drawing.current = false;
    last.current = null;
    recompute();
  };

  const pickSample = (digit: number) => {
    const pool = samples.filter((s) => s.label === digit);
    if (!pool.length) return;
    const i = (cycle.current[digit] ?? 0) % pool.length;
    cycle.current[digit] = i + 1;
    const s = pool[i];
    onChange(s.features, { source: 'sample', label: s.label });
  };

  return (
    <div className="pad">
      <div>
        <div className="canvas-wrap">
          <canvas
            ref={canvas}
            width={SIZE}
            height={SIZE}
            onPointerDown={down}
            onPointerMove={move}
            onPointerUp={up}
            onPointerCancel={up}
            aria-label="Drawing area: draw a digit from 0 to 9"
          />
          {!features && !hasInk && <div className="canvas-hint">Draw a digit 0–9 here</div>}
        </div>
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 10, minWidth: 0 }}>
        <div>
          <div className="tiny muted" style={{ marginBottom: 6 }}>
            What the model sees (8×8, values 0–16)
          </div>
          <div className="grid8" aria-label="8 by 8 feature preview">
            {Array.from({ length: 64 }, (_, k) => (
              <div
                key={k}
                style={{ background: features ? `rgba(79,140,255,${0.08 + (features[k] / 16) * 0.92})` : undefined }}
              />
            ))}
          </div>
        </div>
        <div>
          <div className="tiny muted" style={{ marginBottom: 6 }}>
            …or use a held-out test digit
          </div>
          <div className="samples">
            {Array.from({ length: 10 }, (_, d) => (
              <button key={d} className="sample-btn" onClick={() => pickSample(d)} disabled={disabled || !samples.length}>
                {d}
              </button>
            ))}
          </div>
        </div>
        <button className="btn sm ghost" style={{ alignSelf: 'flex-start' }} onClick={() => clear()} disabled={disabled}>
          <IconEraser size={14} /> Clear
        </button>
      </div>
    </div>
  );
}
