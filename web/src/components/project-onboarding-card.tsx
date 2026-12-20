import { useEffect, useRef, useState } from 'react';
import { Radio, Send, Sparkles, Terminal } from 'lucide-react';
import { AnimatedBadge } from '@/components/motion/animated-badge';
import { toast } from '@/components/motion/animated-toast-stack';
import { Button } from '@/components/motion/button/base';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/motion/card';
import { CopyButton } from '@/components/motion/copy-button';
import { SdkIntegrationPanel } from '@/components/sdk-integration-panel';
import { getStoredAuthToken, trackdockApi, type ProjectType } from '@/lib/api';
import { useT } from '@/lib/app-i18n';

interface ProjectOnboardingCardProps {
  clientId: string;
  projectType?: ProjectType;
  onEventArrived: () => Promise<void>;
}

/**
 * OpenPanel-style empty-project onboarding loop:
 * Shows copy-ready Web / App / Backend SDK snippets pre-populated with the project's live `clientId`,
 * listens on `/v1/live/stream` SSE for the first event, and offers 1-click verification buttons.
 */
export function ProjectOnboardingCard({
  clientId,
  projectType = 'web',
  onEventArrived,
}: ProjectOnboardingCardProps) {
  const t = useT();
  const [sending, setSending] = useState<'single' | 'journey' | null>(null);
  const [listening, setListening] = useState(false);
  const onEventArrivedRef = useRef(onEventArrived);
  const tRef = useRef(t);
  onEventArrivedRef.current = onEventArrived;
  tRef.current = t;

  // Auto-detect first event arriving from user's real app via SSE so the dashboard unlocks live.
  useEffect(() => {
    if (!clientId) return;
    let handled = false;
    const qs = new URLSearchParams({ cid: clientId });
    const token = getStoredAuthToken();
    if (token) qs.set('token', token);
    const es = new EventSource(`/v1/live/stream?${qs.toString()}`);
    es.onopen = () => setListening(true);
    es.onerror = () => setListening(false);
    es.addEventListener('track', () => {
      if (handled) return;
      handled = true;
      toast.success(tRef.current('onboarding.firstEventToast'));
      setTimeout(() => {
        void onEventArrivedRef.current();
      }, 1100);
    });
    return () => {
      es.close();
      setListening(false);
    };
  }, [clientId]);

  const handleSendTest = async () => {
    setSending('single');
    try {
      await trackdockApi.trackTestEvent(clientId, 'screen_view', { source: 'onboarding_test' });
      toast.info(t('onboarding.testSentToast'));
      setTimeout(() => {
        void onEventArrived();
      }, 1200);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to send test event');
    } finally {
      setSending(null);
    }
  };

  const handleSendJourney = async () => {
    setSending('journey');
    try {
      await trackdockApi.sendSampleJourney(clientId);
      toast.info(t('onboarding.journeySentToast'));
      setTimeout(() => {
        void onEventArrived();
      }, 1200);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to send sample journey');
    } finally {
      setSending(null);
    }
  };

  return (
    <Card size="compact" className="border-blue-500/35 bg-card">
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="space-y-1">
            <CardTitle className="flex items-center gap-2 text-sm">
              <Terminal className="size-4 text-blue-400" />
              {t('onboarding.title')}
              <AnimatedBadge
                status={listening ? 'info' : 'neutral'}
                size="sm"
                pulse={listening}
                icon={<Radio className="size-3" />}
              >
                {listening ? t('onboarding.listening') : t('common.connecting')}
              </AnimatedBadge>
            </CardTitle>
            <CardDescription className="text-xs">
              {t('onboarding.desc')}
            </CardDescription>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex items-center gap-1.5 rounded-md border border-border bg-muted/40 px-2.5 py-1 text-xs">
              <span className="text-muted-foreground">client_id:</span>
              <code className="font-mono text-[11px]">{clientId}</code>
              <CopyButton value={clientId} />
            </div>
            <Button
              size="sm"
              variant="outline"
              disabled={sending !== null}
              onClick={handleSendTest}
            >
              <Send className="size-3.5" />
              {sending === 'single' ? t('common.sending') : t('onboarding.sendTest')}
            </Button>
            <Button
              size="sm"
              variant="primary"
              disabled={sending !== null}
              onClick={handleSendJourney}
            >
              <Sparkles className="size-3.5" />
              {sending === 'journey' ? t('common.sending') : t('onboarding.sendJourney')}
            </Button>
          </div>
        </div>
      </CardHeader>
      <CardContent>
        <SdkIntegrationPanel clientId={clientId} projectType={projectType} />
      </CardContent>
    </Card>
  );
}
