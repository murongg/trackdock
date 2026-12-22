import {
  computed,
  defineComponent,
  h,
  onBeforeUnmount,
  onMounted,
  ref,
  watch,
  type PropType,
  type VNode,
} from 'vue';
import {
  DEFAULT_WIDGET_ACCENT,
  fetchBadgeWidget,
  fetchCounterWidget,
  fetchRealtimeWidget,
  observeHostTheme,
  renderBadgeWidgetHtml,
  renderCounterWidgetHtml,
  renderRealtimeWidgetHtml,
  resolveWidgetTheme,
  startWidgetPolling,
  type TrackdockBadgeTheme,
  type TrackdockBadgeWidgetData,
  type TrackdockCounterVariant,
  type TrackdockCounterWidgetData,
  type TrackdockRealtimeWidgetData,
  type TrackdockWidgetTheme,
} from '@trackdock/web';

function useVueWidgetTheme(getTheme: () => TrackdockWidgetTheme) {
  const resolved = ref<'light' | 'dark'>(resolveWidgetTheme(getTheme()));
  let stop: (() => void) | undefined;

  const attach = () => {
    stop?.();
    stop = observeHostTheme(getTheme(), (next) => {
      resolved.value = next;
    });
  };

  onMounted(attach);
  watch(getTheme, attach);
  onBeforeUnmount(() => stop?.());

  return resolved;
}

export const TrackdockCounter = defineComponent({
  name: 'TrackdockCounter',
  props: {
    apiUrl: { type: String, required: true },
    shareId: { type: String, required: true },
    theme: { type: String as PropType<TrackdockWidgetTheme>, default: 'auto' },
    variant: { type: String as PropType<TrackdockCounterVariant>, default: 'pill' },
    accentColor: { type: String, default: DEFAULT_WIDGET_ACCENT },
    label: { type: String, default: 'online now' },
    showBranding: { type: Boolean as PropType<boolean | undefined>, default: undefined },
    pollIntervalMs: { type: Number, default: 15_000 },
  },
  setup(props) {
    const resolvedTheme = useVueWidgetTheme(() => props.theme);
    const data = ref<TrackdockCounterWidgetData | null>(null);
    let stopPoll: (() => void) | undefined;

    const start = () => {
      stopPoll?.();
      stopPoll = undefined;
      if (!props.apiUrl || !props.shareId) return;
      stopPoll = startWidgetPolling(async () => {
        try {
          const res = await fetchCounterWidget(props.apiUrl, props.shareId);
          if (!res) return false;
          data.value = res;
          return true;
        } catch {
          // Keep last value on transient errors.
          return false;
        }
      }, props.pollIntervalMs);
    };

    onMounted(start);
    watch(() => [props.apiUrl, props.shareId, props.pollIntervalMs], start);
    onBeforeUnmount(() => {
      stopPoll?.();
    });

    const html = computed(() =>
      renderCounterWidgetHtml(
        data.value,
        {
          variant: props.variant,
          accentColor: props.accentColor,
          label: props.label,
          showBranding: props.showBranding,
        },
        resolvedTheme.value,
      ),
    );

    return (): VNode =>
      h('span', { style: { display: 'inline-flex' }, innerHTML: html.value });
  },
});

export const TrackdockBadge = defineComponent({
  name: 'TrackdockBadge',
  props: {
    apiUrl: { type: String, required: true },
    shareId: { type: String, required: true },
    theme: { type: String as PropType<TrackdockBadgeTheme>, default: 'dark' },
    accentColor: { type: String, default: DEFAULT_WIDGET_ACCENT },
    label: { type: String, default: '30d visitors' },
    showBranding: { type: Boolean as PropType<boolean | undefined>, default: undefined },
    href: { type: String, default: 'https://trackdock.dev' },
  },
  setup(props) {
    const resolvedTheme = useVueWidgetTheme(() =>
      props.theme === 'accent' ? 'dark' : props.theme,
    );
    const data = ref<TrackdockBadgeWidgetData | null>(null);

    const load = async () => {
      if (!props.apiUrl || !props.shareId) return;
      try {
        const res = await fetchBadgeWidget(props.apiUrl, props.shareId);
        if (res) data.value = res;
      } catch {
        // Ignore transient network failures.
      }
    };

    onMounted(() => void load());
    watch(() => [props.apiUrl, props.shareId], () => void load());

    const html = computed(() =>
      renderBadgeWidgetHtml(
        data.value,
        {
          theme: props.theme,
          accentColor: props.accentColor,
          label: props.label,
          showBranding: props.showBranding,
          href: props.href,
        },
        resolvedTheme.value,
      ),
    );

    return (): VNode =>
      h('span', { style: { display: 'inline-flex' }, innerHTML: html.value });
  },
});

export const TrackdockRealtime = defineComponent({
  name: 'TrackdockRealtime',
  props: {
    apiUrl: { type: String, required: true },
    shareId: { type: String, required: true },
    theme: { type: String as PropType<TrackdockWidgetTheme>, default: 'auto' },
    accentColor: { type: String, default: DEFAULT_WIDGET_ACCENT },
    transparent: { type: Boolean, default: false },
    pollIntervalMs: { type: Number, default: 15_000 },
  },
  setup(props) {
    const resolvedTheme = useVueWidgetTheme(() => props.theme);
    const data = ref<TrackdockRealtimeWidgetData | null>(null);
    let stopPoll: (() => void) | undefined;

    const start = () => {
      stopPoll?.();
      stopPoll = undefined;
      if (!props.apiUrl || !props.shareId) return;
      stopPoll = startWidgetPolling(async () => {
        try {
          const res = await fetchRealtimeWidget(props.apiUrl, props.shareId);
          if (!res) return false;
          data.value = res;
          return true;
        } catch {
          // Keep last value on transient errors.
          return false;
        }
      }, props.pollIntervalMs);
    };

    onMounted(start);
    watch(() => [props.apiUrl, props.shareId, props.pollIntervalMs], start);
    onBeforeUnmount(() => {
      stopPoll?.();
    });

    const html = computed(() =>
      renderRealtimeWidgetHtml(
        data.value,
        { accentColor: props.accentColor, transparent: props.transparent },
        resolvedTheme.value,
      ),
    );

    return (): VNode => h('div', { innerHTML: html.value });
  },
});
