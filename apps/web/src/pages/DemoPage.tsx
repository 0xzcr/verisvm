import { useCallback } from 'react';
import { ProtocolTrace } from '../components/ProtocolTrace';
import { ProviderPanel } from '../components/ProviderPanel';
import { ScenarioBar } from '../components/ScenarioBar';
import { UserPanel } from '../components/UserPanel';
import { useStore } from '../lib/store';

export function DemoPage() {
  const s = useStore();
  const selected = s.models.find((m) => m.modelId === s.selectedModelId) ?? s.models[0] ?? null;
  const premium = s.models.find((m) => m.modelId === 'digits-pro') ?? null;
  const ensureFeatures = useCallback(() => s.features ?? s.samples[0]?.features ?? null, [s.features, s.samples]);

  return (
    <>
      <ScenarioBar premium={premium} ensureFeatures={ensureFeatures} onSelectModel={s.setSelectedModelId} />
      <div className="demo-grid">
        <UserPanel
          selectedModel={selected}
          onSelectModel={s.setSelectedModelId}
          features={s.features}
          onFeatures={s.setFeatures}
        />
        <ProtocolTrace />
        <ProviderPanel />
      </div>
    </>
  );
}
