import { useCallback, useMemo } from 'react';
import { useRecoilValue } from 'recoil';
import { useGetEndpointsQuery, useGetStartupConfig } from '~/data-provider';
import useSelectMention from '~/hooks/Input/useSelectMention';
import { useGetConversation, useNewConvo } from '~/hooks';
import store from '~/store';

/** Name of the model spec in librechat.yaml tuned for low-latency spoken replies. */
export const VOICE_SPEC_NAME = 'voice';

/** Switches the active conversation to the voice spec, when that spec is configured. */
export default function useVoiceSpec(index: number) {
  const { data: startupConfig } = useGetStartupConfig();
  const { data: endpointsConfig = {} } = useGetEndpointsQuery();
  const currentSpec = useRecoilValue(store.conversationSpecByIndex(index));
  const getConversation = useGetConversation(index);
  const { newConversation } = useNewConvo(index);

  const modelSpecs = useMemo(() => startupConfig?.modelSpecs?.list ?? [], [startupConfig]);
  const { onSelectSpec } = useSelectMention({
    modelSpecs,
    getConversation,
    endpointsConfig,
    newConversation,
    returnHandlers: true,
  });

  return useCallback(() => {
    if (currentSpec === VOICE_SPEC_NAME) {
      return;
    }
    const voiceSpec = modelSpecs.find((spec) => spec.name === VOICE_SPEC_NAME);
    if (voiceSpec) {
      onSelectSpec?.(voiceSpec);
    }
  }, [currentSpec, modelSpecs, onSelectSpec]);
}
