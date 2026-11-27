import { memo, useCallback, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { AudioLines, X } from 'lucide-react';
import { TooltipAnchor } from '@librechat/client';
import type { TAskFunction } from '~/common';
import type { VoiceState } from './useVoiceSession';
import useVoiceSession from './useVoiceSession';
import useVoiceSpec from './useVoiceSpec';
import { useLocalize } from '~/hooks';
import Orb from './Orb';

const STATUS_KEYS = {
  idle: 'com_ui_voice_listening',
  listening: 'com_ui_voice_listening',
  transcribing: 'com_ui_voice_transcribing',
  thinking: 'com_ui_voice_thinking',
  speaking: 'com_ui_voice_speaking',
  error: 'com_ui_voice_mic_denied',
} as const satisfies Record<VoiceState, string>;

function VoiceOverlay({
  ask,
  index,
  onClose,
}: {
  ask: TAskFunction;
  index: number;
  onClose: () => void;
}) {
  const localize = useLocalize();
  const { state, transcript, reply, levelRef, start, stop, interact } = useVoiceSession({
    ask,
    index,
  });

  const switchToVoiceModel = useVoiceSpec(index);

  useEffect(() => {
    switchToVoiceModel();
    void start();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const close = useCallback(() => {
    stop();
    onClose();
  }, [onClose, stop]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        close();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [close]);

  const caption = state === 'speaking' ? reply : transcript;

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      aria-label={localize('com_ui_voice_mode')}
      className="bg-surface-primary/95 fixed inset-0 z-[200] flex flex-col items-center justify-between px-6 py-10 backdrop-blur-md"
    >
      <div className="text-sm font-medium text-text-secondary">{localize('com_ui_voice_mode')}</div>

      <div className="flex flex-col items-center gap-8">
        <Orb
          state={state}
          levelRef={levelRef}
          onClick={interact}
          label={localize('com_ui_voice_tap_hint')}
        />
        <p aria-live="polite" className="text-lg font-medium text-text-primary">
          {localize(STATUS_KEYS[state])}
        </p>
        <p className="line-clamp-4 max-w-xl text-center text-base text-text-secondary">{caption}</p>
      </div>

      <div className="flex flex-col items-center gap-3">
        <p className="text-xs text-text-tertiary">{localize('com_ui_voice_tap_hint')}</p>
        <button
          type="button"
          onClick={close}
          aria-label={localize('com_ui_voice_end')}
          className="flex size-14 items-center justify-center rounded-full bg-red-500 text-white shadow-lg transition-transform hover:scale-105"
        >
          <X className="size-6" aria-hidden="true" />
        </button>
      </div>
    </div>,
    document.body,
  );
}

function VoiceModeButton({
  ask,
  index,
  disabled,
}: {
  ask: TAskFunction;
  index: number;
  disabled: boolean;
}) {
  const localize = useLocalize();
  const [open, setOpen] = useState(false);
  const handleClose = useCallback(() => setOpen(false), []);

  return (
    <>
      <TooltipAnchor
        description={localize('com_ui_voice_mode')}
        render={
          <button
            id="voice-mode"
            type="button"
            aria-label={localize('com_ui_voice_mode')}
            onClick={() => setOpen(true)}
            disabled={disabled}
            className="flex size-9 items-center justify-center rounded-full p-1 transition-colors hover:bg-surface-hover"
          >
            <AudioLines className="size-5 stroke-text-secondary" aria-hidden="true" />
          </button>
        }
      />
      {open && <VoiceOverlay ask={ask} index={index} onClose={handleClose} />}
    </>
  );
}

export default memo(VoiceModeButton);
