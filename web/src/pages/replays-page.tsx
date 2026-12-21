import { useProjectTimezone, projectTime } from '@/lib/timezone';
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ArrowUpRight,
  Code2,
  MousePointerClick,
  Navigation,
  Pause,
  Play,
  RotateCcw,
  Search,
  Send,
  Video,
} from 'lucide-react';
import { CodeBlock } from '@/components/agents/code-block';
import { AnimatedBadge } from '@/components/motion/animated-badge';
import { toast } from '@/components/motion/animated-toast-stack';
import { Button } from '@/components/motion/button/base';
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/motion/card';
import { Input } from '@/components/motion/input';
import { InlineSlider } from '@/components/motion/range-slider-inline';
import { Tabs, TabsList, TabsTrigger } from '@/components/motion/tabs';
import {
  buildDateRange,
  trackdockApi,
  type ReplaySegmentDto,
  type ReplaySessionDto,
  type TimeRangeKey,
} from '@/lib/api';
import { useT } from '@/lib/app-i18n';

interface ReplayFrame {
  type: string;
  timestamp: number;
  href?: string;
  path?: string;
  target?: string;
  width?: number;
  height?: number;
  raw: Record<string, unknown>;
}

interface ReplaysPageProps {
  clientId: string;
  range: TimeRangeKey;
  refreshTick: number;
  onOpenProfile: (profileId: string) => void;
}

export function ReplaysPage({
  clientId,
  range,
  refreshTick,
  onOpenProfile,
}: ReplaysPageProps) {
  const t = useT();
  const timezone = useProjectTimezone();
  const [search, setSearch] = useState('');
  const [sessions, setSessions] = useState<ReplaySessionDto[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [segments, setSegments] = useState<ReplaySegmentDto[]>([]);
  const [frameIdx, setFrameIdx] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState<1 | 2 | 4>(1);
  const [showRaw, setShowRaw] = useState(false);
  const [sendingReplay, setSendingReplay] = useState(false);

  const loadSessions = useCallback(async () => {
    if (!clientId) return;
    try {
      const list = await trackdockApi.listReplays(clientId, buildDateRange(range, Date.now(), timezone), 40);
      setSessions(list);
      setActiveId((prev) => (prev && list.some((s) => s.session_id === prev) ? prev : list[0]?.session_id ?? null));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to load session replays');
    }
  }, [timezone, clientId, range]);

  const handleSendTestReplay = async () => {
    if (!clientId) return;
    setSendingReplay(true);
    try {
      const res = await trackdockApi.sendTestReplay(clientId);
      toast.success('Test replay recorded (5 frames)');
      await loadSessions();
      setActiveId(res.sessionId);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to send test replay');
    } finally {
      setSendingReplay(false);
    }
  };

  useEffect(() => {
    void loadSessions();
  }, [loadSessions, refreshTick]);

  useEffect(() => {
    setPlaying(false);
    setFrameIdx(0);
    if (!clientId || !activeId) {
      setSegments([]);
      return;
    }
    void trackdockApi
      .replaySegments(clientId, activeId)
      .then(setSegments)
      .catch(() => setSegments([]));
  }, [clientId, activeId]);

  const frames = useMemo<ReplayFrame[]>(() => {
    const out: ReplayFrame[] = [];
    for (const seg of segments) {
      const arr = Array.isArray(seg.payload) ? seg.payload : [];
      for (const item of arr) {
        const obj = (item && typeof item === 'object' ? item : { value: item }) as Record<
          string,
          unknown
        >;
        const rawTs = obj.timestamp;
        const parsedTs =
          typeof rawTs === 'number'
            ? rawTs
            : typeof rawTs === 'string' && rawTs.trim()
              ? Number.isFinite(Number(rawTs))
                ? Number(rawTs)
                : Date.parse(rawTs)
              : seg.started_at_ms;
        out.push({
          type: String(obj.type ?? 'event'),
          timestamp: Number.isFinite(parsedTs) ? parsedTs : seg.started_at_ms,
          href: typeof obj.href === 'string' ? obj.href : undefined,
          path: typeof obj.path === 'string' ? obj.path : undefined,
          target: typeof obj.target === 'string' ? obj.target : undefined,
          width: typeof obj.width === 'number' ? obj.width : undefined,
          height: typeof obj.height === 'number' ? obj.height : undefined,
          raw: obj,
        });
      }
    }
    return out;
  }, [segments]);

  useEffect(() => {
    if (!playing || frames.length <= 1) return;
    const timer = setInterval(() => {
      setFrameIdx((prev) => {
        if (prev + 1 >= frames.length) {
          setPlaying(false);
          return prev;
        }
        return prev + 1;
      });
    }, Math.round(1200 / speed));
    return () => clearInterval(timer);
  }, [playing, frames.length, speed]);

  const filteredSessions = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return sessions;
    return sessions.filter(
      (s) =>
        s.session_id.toLowerCase().includes(q) || s.profile_id.toLowerCase().includes(q),
    );
  }, [sessions, search]);

  const activeSession = sessions.find((s) => s.session_id === activeId) ?? null;
  const currentFrame = frames[frameIdx] ?? null;
  const activeUrl =
    frames
      .slice(0, frameIdx + 1)
      .reverse()
      .find((f) => f.href || f.path)?.href ??
    frames
      .slice(0, frameIdx + 1)
      .reverse()
      .find((f) => f.path)?.path ??
    'https://app.example.test/';
  const viewport = frames.find((f) => f.width && f.height);

  return (
    <div className="grid gap-5 lg:grid-cols-[330px_1fr]">
      {/* Left Session List */}
      <Card size="compact">
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-sm">
            <Video className="size-4 text-muted-foreground" />
            {t('replays.title', { count: sessions.length })}
          </CardTitle>
          <CardDescription>{t('replays.desc')}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <Input
            value={search}
            onChange={setSearch}
            placeholder={t('replays.searchPlaceholder')}
            leftIcon={<Search className="size-3.5 text-muted-foreground" />}
          />
          <div className="max-h-[520px] space-y-1.5 overflow-y-auto pr-1">
            {filteredSessions.length === 0 ? (
              <div className="py-10 text-center text-xs text-muted-foreground">
                {t('replays.emptyList')}
              </div>
            ) : (
              filteredSessions.map((s) => (
                <button
                  key={s.session_id}
                  type="button"
                  onClick={() => setActiveId(s.session_id)}
                  className={`flex w-full cursor-pointer items-center justify-between rounded-lg border px-3 py-2.5 text-left text-xs transition-colors ${
                    activeId === s.session_id
                      ? 'border-blue-500/60 bg-blue-500/10'
                      : 'border-border/70 hover:bg-muted/40'
                  }`}
                >
                  <div className="min-w-0">
                    <div className="truncate font-mono font-semibold">{s.session_id}</div>
                    <div className="mt-0.5 truncate font-mono text-[10px] text-muted-foreground">
                      {s.profile_id || 'anonymous'} · {Math.round(s.duration_ms / 1000)}s
                    </div>
                  </div>
                  <AnimatedBadge status="neutral" size="sm" showIcon={false}>
                    {s.event_count} ops
                  </AnimatedBadge>
                </button>
              ))
            )}
          </div>
        </CardContent>
      </Card>

      {/* Right Interactive Scrubber Player */}
      <div className="space-y-4">
        <Card size="compact">
          <CardHeader>
            <CardTitle className="flex items-center gap-2 font-mono text-sm">
              {activeSession ? activeSession.session_id : t('replays.playerTitle')}
              {activeSession?.profile_id && (
                <button
                  type="button"
                  onClick={() => onOpenProfile(activeSession.profile_id)}
                  className="inline-flex cursor-pointer items-center gap-1 rounded border border-border px-2 py-0.5 text-[11px] font-normal text-blue-400 hover:bg-muted/40"
                >
                  {activeSession.profile_id}
                  <ArrowUpRight className="size-3" />
                </button>
              )}
            </CardTitle>
            <CardDescription className="font-mono text-[11px]">
              {activeSession
                ? `${segments.length} segments · ${frames.length} frames · ${Math.round(activeSession.duration_ms / 1000)}s`
                : t('replays.selectSession')}
            </CardDescription>
            <CardAction>
              <div className="flex items-center gap-1.5">
                <Button
                  size="sm"
                  variant="outline"
                  disabled={sendingReplay || !clientId}
                  onClick={handleSendTestReplay}
                >
                  <Send className="size-3.5" />
                  {sendingReplay ? t('replays.recording') : t('replays.sendTest')}
                </Button>
                <Button size="sm" variant="outline" onClick={() => setShowRaw((v) => !v)}>
                  <Code2 className="size-3.5" />
                  {showRaw ? t('replays.hideJson') : t('replays.rawSegments')}
                </Button>
              </div>
            </CardAction>
          </CardHeader>
          <CardContent className="space-y-4">
            {/* Simulated Browser Stage */}
            <div className="overflow-hidden rounded-lg border border-border bg-muted/20">
              <div className="flex items-center justify-between border-b border-border bg-muted/40 px-3 py-2 font-mono text-[11px]">
                <div className="flex items-center gap-2 truncate">
                  <span className="size-2 rounded-full bg-zinc-500" />
                  <span className="size-2 rounded-full bg-zinc-500" />
                  <span className="size-2 rounded-full bg-zinc-500" />
                  <span className="ml-2 truncate text-muted-foreground">{activeUrl}</span>
                </div>
                <span className="shrink-0 text-[10px] text-muted-foreground">
                  {viewport ? `${viewport.width}×${viewport.height}` : '1440×900'}
                </span>
              </div>

              <div className="flex min-h-[240px] flex-col items-center justify-center gap-3 p-6 text-center">
                {currentFrame ? (
                  <>
                    <div className="flex size-11 items-center justify-center rounded-full border border-blue-500/40 bg-blue-500/10 text-blue-400">
                      {currentFrame.type === 'navigate' ? (
                        <Navigation className="size-5" />
                      ) : (
                        <MousePointerClick className="size-5" />
                      )}
                    </div>
                    <div className="font-mono text-sm font-semibold uppercase tracking-wide">
                      {currentFrame.type}
                    </div>
                    <div className="max-w-md rounded-md border border-border bg-background/80 px-3 py-1.5 font-mono text-xs text-muted-foreground">
                      {currentFrame.target || currentFrame.path || currentFrame.href || 'DOM Frame'}
                    </div>
                    <div className="font-mono text-[11px] text-muted-foreground">
                      Frame {frameIdx + 1} / {frames.length} ·{' '}
                      {Number.isFinite(currentFrame.timestamp)
                        ? `${projectTime(currentFrame.timestamp, timezone)} ${timezone}`
                        : '—'}
                    </div>
                  </>
                ) : (
                  <div className="max-w-lg space-y-3 text-left">
                    <div className="text-center text-xs text-muted-foreground">
                      {t('replays.emptyStage')}
                    </div>
                    <CodeBlock
                      language="bash"
                      filename="ingest-replay.sh"
                      code={`curl -X POST ${typeof window !== 'undefined' ? window.location.origin : 'http://localhost:3000'}/v1/ingest/replay \\
  -H "Content-Type: application/json" \\
  -H "trackdock-client-id: ${clientId || '<client-id>'}" \\
  -d '{"session_id":"sess_01","profile_id":"user_1","seq":0,"started_at_ms":${Date.now() - 4200},"ended_at_ms":${Date.now()},"events":[{"type":"navigate","path":"/pricing"},{"type":"click","target":"button#upgrade"}]}'`}
                    />
                  </div>
                )}
              </div>
            </div>

            {/* Scrubber Transport Bar */}
            {frames.length > 0 && (
              <div className="flex flex-wrap items-center gap-3 rounded-lg border border-border bg-muted/20 px-3 py-2.5">
                <Button
                  size="sm"
                  variant="primary"
                  disabled={frames.length <= 1}
                  onClick={() => {
                    if (frames.length <= 1) return;
                    if (frameIdx >= frames.length - 1) setFrameIdx(0);
                    setPlaying((p) => !p);
                  }}
                >
                  {playing ? <Pause className="size-3.5" /> : <Play className="size-3.5" />}
                  {playing ? t('common.pause') : t('replays.play')}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    setPlaying(false);
                    setFrameIdx(0);
                  }}
                >
                  <RotateCcw className="size-3.5" />
                </Button>
                <div className="min-w-[180px] flex-1">
                  <InlineSlider
                    label={t('replays.frame')}
                    value={frameIdx}
                    min={0}
                    max={Math.max(1, frames.length - 1)}
                    step={1}
                    format={(v) => `${Math.round(v) + 1}/${frames.length}`}
                    onValueChange={(v) => {
                      setPlaying(false);
                      setFrameIdx(Math.min(frames.length - 1, Math.max(0, Math.round(v))));
                    }}
                  />
                </div>
                <Tabs
                  value={String(speed)}
                  onValueChange={(v) => setSpeed(Number(v) as 1 | 2 | 4)}
                  variant="segment"
                >
                  <TabsList>
                    <TabsTrigger value="1">1x</TabsTrigger>
                    <TabsTrigger value="2">2x</TabsTrigger>
                    <TabsTrigger value="4">4x</TabsTrigger>
                  </TabsList>
                </Tabs>
              </div>
            )}

            {/* Synced Frame Action Steps */}
            {frames.length > 0 && (
              <div className="grid gap-1.5 sm:grid-cols-2">
                {frames.map((f, idx) => (
                  <button
                    key={idx}
                    type="button"
                    onClick={() => {
                      setPlaying(false);
                      setFrameIdx(idx);
                    }}
                    className={`flex cursor-pointer items-center justify-between rounded-md border px-2.5 py-1.5 text-left font-mono text-[11px] ${
                      idx === frameIdx
                        ? 'border-blue-500/60 bg-blue-500/10 text-foreground'
                        : 'border-border/60 text-muted-foreground hover:bg-muted/30'
                    }`}
                  >
                    <span className="truncate">
                      #{idx + 1} {f.type} · {f.target || f.path || f.href || 'frame'}
                    </span>
                  </button>
                ))}
              </div>
            )}
          </CardContent>
        </Card>

        {showRaw && segments.length > 0 && (
          <Card size="compact">
            <CardHeader>
              <CardTitle className="text-sm">{t('replays.rawTitle')}</CardTitle>
            </CardHeader>
            <CardContent>
              <CodeBlock
                code={JSON.stringify(segments, null, 2)}
                language="json"
                filename={`${activeId ?? 'replay'}.json`}
              />
            </CardContent>
          </Card>
        )}
      </div>
    </div>
  );
}
