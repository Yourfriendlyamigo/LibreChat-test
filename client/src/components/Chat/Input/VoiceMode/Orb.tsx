import { memo, useEffect, useRef } from 'react';
import type { MutableRefObject } from 'react';
import type { VoiceState } from './useVoiceSession';

const PALETTE: Record<VoiceState, [string, string]> = {
  idle: ['#1BA5F7', '#0B5C8F'],
  listening: ['#1BA5F7', '#0B5C8F'],
  transcribing: ['#4CC3FF', '#1BA5F7'],
  thinking: ['#8AB8FF', '#F7690B'],
  speaking: ['#F7690B', '#C24A00'],
  error: ['#9CA3AF', '#4B5563'],
};

function Orb({
  state,
  levelRef,
  onClick,
  label,
}: {
  state: VoiceState;
  levelRef: MutableRefObject<number>;
  onClick: () => void;
  label: string;
}) {
  const coreRef = useRef<HTMLButtonElement>(null);
  const haloRef = useRef<HTMLDivElement>(null);
  const stateRef = useRef(state);
  stateRef.current = state;

  useEffect(() => {
    let frame = 0;
    const animate = (time: number) => {
      const level = levelRef.current;
      const current = stateRef.current;
      const breathing =
        current === 'thinking' || current === 'transcribing'
          ? (Math.sin(time / 380) + 1) * 0.05
          : 0;
      const idleDrift = (Math.sin(time / 900) + 1) * 0.015;
      const scale = 1 + level * 0.55 + breathing + idleDrift;
      const wobble = Math.sin(time / 260) * level * 8;
      if (coreRef.current) {
        coreRef.current.style.transform = `scale(${scale}) rotate(${(time / 40) % 360}deg)`;
        coreRef.current.style.borderRadius = `${50 + wobble}% ${50 - wobble}% ${50 + wobble / 2}% ${50 - wobble / 2}%`;
      }
      if (haloRef.current) {
        haloRef.current.style.transform = `scale(${1.15 + level * 0.9 + breathing * 2})`;
        haloRef.current.style.opacity = `${0.25 + level * 0.6}`;
      }
      frame = window.requestAnimationFrame(animate);
    };
    frame = window.requestAnimationFrame(animate);
    return () => window.cancelAnimationFrame(frame);
  }, [levelRef]);

  const [primary, secondary] = PALETTE[state];

  return (
    <div className="relative flex size-72 items-center justify-center">
      <div
        ref={haloRef}
        aria-hidden="true"
        className="absolute inset-0 rounded-full blur-3xl transition-colors duration-700"
        style={{ background: `radial-gradient(circle, ${primary} 0%, transparent 70%)` }}
      />
      <button
        ref={coreRef}
        type="button"
        onClick={onClick}
        aria-label={label}
        className="relative size-52 cursor-pointer shadow-2xl outline-none transition-[background] duration-700 focus-visible:ring-4 focus-visible:ring-white/60"
        style={{
          background: `radial-gradient(circle at 30% 30%, #ffffff 0%, ${primary} 35%, ${secondary} 100%)`,
          willChange: 'transform, border-radius',
        }}
      />
    </div>
  );
}

export default memo(Orb);
